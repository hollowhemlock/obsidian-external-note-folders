export interface ExternalScanActivity extends ExternalScanProgress {
  readonly cancel: (() => void) | undefined;
  readonly label: string;
  readonly message: string;
  readonly settled: Promise<void>;
  readonly startedAt: number;
}

export interface ExternalScanControl {
  onProgress: (counts: ExternalScanProgress) => void;
  signal: AbortSignal;
}

interface ExternalScanProgress {
  directories: number;
  markers: number;
  notes?: number;
}

const MS_PER_SECOND = 1000;

export class ExternalScanBusyError extends Error {
  public constructor(public readonly active: ExternalScanActivity) {
    super(`${active.message}. Try again when the scan finishes.`);
  }
}

/** One broad traversal at a time. A confirmed operation can retain its slot through verification. */
export class ExternalScanCoordinator {
  public get active(): ExternalScanActivity | undefined {
    return this.current;
  }

  private current: ExternalScanActivity | undefined;

  private disposed = false;

  public constructor(private readonly onBusy?: (active: ExternalScanActivity) => void) {
  }

  public dispose(): void {
    this.disposed = true;
    this.current?.cancel?.();
  }

  public reportBusy(): boolean {
    if (!this.current) {
      return false;
    }
    this.onBusy?.(this.current);
    return true;
  }

  public async run<T>(
    label: string,
    operation: (control: ExternalScanControl) => Promise<T>,
    options: { cancellable?: boolean; signal?: AbortSignal } = {}
  ): Promise<T> {
    options.signal?.throwIfAborted();
    if (this.disposed) {
      throw new DOMException('Plugin unloaded.', 'AbortError');
    }
    if (this.current) {
      this.reportBusy();
      throw new ExternalScanBusyError(this.current);
    }

    const controller = new AbortController();
    const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
    let release!: () => void;
    const settled = new Promise<void>((resolve) => {
      release = resolve;
    });
    const startedAt = Date.now();
    const cancel = (): void => {
      if (this.current === active) {
        controller.abort();
      }
    };
    const active: ExternalScanActivity = {
      get cancel() {
        return options.cancellable && !signal.aborted ? cancel : undefined;
      },
      directories: 0,
      label,
      markers: 0,
      get message() {
        const seconds = Math.floor((Date.now() - startedAt) / MS_PER_SECOND);
        const notes = this.notes ? ` · ${this.notes.toLocaleString()} notes` : '';
        return `${signal.aborted ? 'Cancelling… ' : ''}${label} · ${this.directories.toLocaleString()} folders checked${notes} · ${String(seconds)}s`;
      },
      settled,
      startedAt
    };
    this.current = active;
    try {
      const result = await operation({
        onProgress: (counts): void => {
          Object.assign(active, counts);
        },
        signal
      });
      signal.throwIfAborted();
      return result;
    } catch (error: unknown) {
      signal.throwIfAborted();
      throw error;
    } finally {
      // Cancellation signals the worker. Only its completion proves that pending reads have drained.
      this.current = undefined;
      release();
    }
  }
}
