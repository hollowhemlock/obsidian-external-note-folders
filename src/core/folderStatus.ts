// eslint-disable-next-line import-x/no-nodejs-modules -- Pure path computation follows ADR-0016.
import path from 'node:path';

import type {
  AuditNote,
  AuditSnapshot
} from './auditTypes.ts';
import type { EvidenceState } from './folderStatusTypes.ts';
import type { LeafNoteMatch } from './leafQuery.ts';
import type { LeafTreeNode } from './leafTree.ts';

import {
  descendantMarkerExplanation,
  evidenceExplanation
} from './folderInspection.ts';
import { auditIssueScope } from './folderInspectionBuild.ts';
import { classifyLeafSegments } from './leafQuery.ts';
import { findLegacyMarkerConflict } from './marker.ts';
import { hasObservedBinding } from './observedBinding.ts';
import {
  deriveExternalFolderPath,
  normalizePathForIdentity as identity
} from './pathPolicy.ts';

/** Enrich physical topology without inferring identity from names. */
export function* folderStatusSteps(scan: AuditSnapshot, tree: LeafTreeNode[]): Generator<void, void> {
  const nodes = new Map(tree.map((node) => [node.id, node]));
  const byUuid = new Map<string, AuditNote[]>();
  const byName = new Map<string, AuditNote[]>();
  const byTarget = new Map<string, AuditNote[]>();
  const markers = new Map<string, typeof scan.markers>();
  const foldersByUuid = new Map<string, string[]>();
  const expected = new Map<string, string>();
  const complete = !scan.issues.some((issue) => issue.unchecked);
  const pathsComplete = !scan.issues.some((issue) =>
    issue.unchecked && issue.kind !== 'note'
    && auditIssueScope(scan, issue) === 'vault'
  );
  const root = identity(scan.externalRoot);
  const rootUnchecked = scan.external.accessErrors.length > 0;
  const rootMarked = scan.markers.some((marker) => identity(marker.folderPath) === root);
  const excluded = new Set(scan.external.ignoredDirectories.map((folder) => identity(folder.folderPath)));

  function add<T>(map: Map<string, T[]>, key: string, value: T): void {
    const list = map.get(key) ?? [];
    list.push(value);
    map.set(key, list);
  }
  function match(note: AuditNote): LeafNoteMatch {
    return {
      absolutePath: note.notePath,
      notePath: note.relativePath,
      status: note.uuid && scan.vault.duplicatePaths.has(note.uuid) ? 'duplicate-uuid' : note.status
    };
  }
  function ensure(folder: string): LeafTreeNode {
    const key = identity(folder);
    const prior = nodes.get(key);
    if (prior) {
      return prior;
    }
    const relativePath = path.relative(scan.externalRoot, folder);
    const segments = relativePath.split(path.sep);
    const parentPath = path.dirname(folder);
    const parent = identity(parentPath) === root ? null : ensure(parentPath);
    const node: LeafTreeNode = {
      blocked: true,
      categories: classifyLeafSegments(segments),
      children: [],
      conflict: false,
      covered: parent ? parent.covered || parent.markers.length > 0 : rootMarked,
      descendantIssues: 0,
      folderPath: folder,
      id: key,
      issues: [],
      kind: 'virtual',
      markers: [],
      notes: [],
      parent: parent?.id ?? null,
      relativePath,
      searchText: relativePath.toLowerCase(),
      segments,
      total: 0,
      unchecked: parent?.unchecked ?? rootUnchecked
    };
    parent?.children.push(key);
    nodes.set(key, node);
    tree.push(node);
    return node;
  }
  for (const note of scan.notes) {
    if (note.uuid) {
      add(byUuid, note.uuid, note);
    }
    add(byName, path.posix.basename(note.relativePath, '.md').toLowerCase(), note);
    try {
      const target = deriveExternalFolderPath(note.relativePath, scan.externalRoot);
      expected.set(note.relativePath, target);
      add(byTarget, identity(target), note);
      if (note.uuid || (byTarget.get(identity(target))?.length ?? 0) > 1) {
        ensure(target);
      }
    } catch { /* Invalid note paths have no target association. */ }
    yield;
  }
  const unsafe = yield* unverifiedMarkerFolders(scan);
  for (const marker of scan.markers) {
    add(markers, identity(marker.folderPath), marker);
    if (marker.uuid) {
      add(foldersByUuid, marker.uuid, marker.folderPath);
    }
    yield;
  }
  function verified(folder: string, uuid: string): boolean {
    const id = identity(folder);
    const node = nodes.get(id);
    if (id === root || node?.kind !== 'directory' || node.unchecked || unsafe.has(folder) || excluded.has(id)) {
      return false;
    }
    // Distinct physical directories may have the same normalized tree key.
    const local = markers.get(id)?.filter((marker) => marker.folderPath === folder) ?? [];
    const valid = local.filter((marker): marker is { format: 'legacy' | 'uuid-named' } & typeof marker =>
      marker.status === 'valid' && (marker.format === 'legacy' || marker.format === 'uuid-named')
    );
    return valid.length === local.length && valid.some((marker) => marker.uuid === uuid) && !findLegacyMarkerConflict(valid);
  }
  function enrich(node: LeafTreeNode): void {
    if (excluded.has(node.id)) {
      node.kind = 'excluded';
    }
    const exact = byTarget.get(node.id) ?? [];
    const local = markers.get(node.id) ?? [];
    const associated = new Map(exact.map((note) => [note.relativePath, note]));
    for (const marker of local) {
      for (const note of byUuid.get(marker.uuid) ?? []) {
        associated.set(note.relativePath, note);
      }
    }
    const notes = [...associated.values()];
    node.notes = notes.map((note) => {
      const atPath = exact.includes(note);
      const byIdentity = local.some((marker) => !!note.uuid && marker.uuid === note.uuid);
      let association: LeafNoteMatch['association'] = 'uuid';
      if (atPath) {
        association = byIdentity ? 'exact+uuid' : 'exact';
      }
      if (atPath && note.uuid && (exact.length > 1 || !local.length)) {
        const matchedFolders = [...new Set(foldersByUuid.get(note.uuid))].filter((folder) => verified(folder, note.uuid));
        return { ...match(note), association, matchedFolders, uuid: note.uuid };
      }
      return { ...match(note), association };
    });
    node.searchText = [node.relativePath, ...notes.map((note) => note.relativePath)].join('\n').toLowerCase();
    const valid = notes.filter((note) => !!note.uuid);
    const relatedFolders = [...new Set(valid.flatMap((note) => foldersByUuid.get(note.uuid) ?? []))];
    const uncheckedMarker = local.some((marker) => marker.status === 'unchecked-marker');
    const localUuids = new Set(local.filter((marker) => marker.status === 'valid' && marker.uuid !== '').map((marker) => marker.uuid));
    const invalid = invalidEvidence();
    function invalidEvidence(): boolean {
      return local.some(isInvalidMarker)
        || notes.some((note) => ['duplicate-uuid', 'invalid-property'].includes(match(note).status))
        || local.some((marker) => scan.external.duplicatePaths.has(marker.uuid))
        || localUuids.size > 1 || exact.length > 1 || notes.length > 1;
    }
    const nestedBinding = hasNestedBinding(node.covered, local);
    const conflict = nestedBinding || local.some((marker) => !!marker.uuid && exact.some((note) => !!note.uuid && note.uuid !== marker.uuid));
    const binding = uniqueBinding();
    function uniqueBinding(): AuditNote | undefined {
      const uuid = localUuids.size === 1 ? [...localUuids][0] : undefined;
      return uuid && (byUuid.get(uuid)?.length === 1)
        ? byUuid.get(uuid)?.[0]
        : undefined;
    }
    const candidates = (byName.get(path.basename(node.folderPath).toLowerCase()) ?? []).filter((note) => !associated.has(note.relativePath)).map(match);
    const classification = classify();
    function classify(): string {
      let status = node.covered ? 'Inside a marked folder' : 'Unassigned folder';
      if (!node.covered) {
        if (candidates.length) {
          status = 'Possible name matches';
        }
        if (exact.length) {
          status = valid.length ? 'Marker absent here' : 'Possible adoption candidate';
        }
        if (local.length) {
          status = 'No matching note identity';
        }
        if (binding) {
          status = identity(expected.get(binding.relativePath) ?? '') === node.id ? 'Bound at expected path' : 'Bound at different path';
        }
      }
      if (node.kind === 'virtual') {
        status = relatedFolders.length ? 'Expected path differs; bound elsewhere' : 'Not present in scanned root';
      }
      if (node.unchecked || uncheckedMarker || notes.some((note) => note.status === 'unchecked-frontmatter')) {
        status = 'Unchecked';
      }
      if (invalid) {
        status = 'Ambiguous or invalid evidence';
      }
      if (conflict) {
        status = 'Identity conflict';
      }
      if (node.kind === 'excluded') {
        status = 'Excluded from scan';
      }
      return status;
    }
    node.conflict = hasConflict(node.conflict, invalid, conflict);
    const physicalLeaf = node.kind === 'directory' && !node.unchecked && !node.children.some((id) => nodes.get(id)?.kind !== 'virtual');
    function markerState(): EvidenceState {
      if (local.some(isInvalidMarker)) {
        return 'invalid';
      }
      if (uncheckedMarker) {
        return 'unchecked';
      }
      if (local.length) {
        return 'present';
      }
      return node.unchecked ? 'unchecked' : 'absent';
    }
    function yamlState(): EvidenceState {
      if (notes.some((note) => note.status === 'unchecked-frontmatter')) {
        return 'unchecked';
      }
      if (notes.some((note) => note.status === 'invalid-property')) {
        return 'invalid';
      }
      return valid.length ? 'present' : 'absent';
    }
    node.evidence = {
      candidates,
      confidence: complete ? 'checked' : 'provisional',
      exact: presence(exact.length > 0, pathsComplete),
      explanations: [
        ...nestedBindingExplanations(nestedBinding),
        ...(local.some((marker) => marker.format === 'legacy')
          ? ['Legacy .exnf marker evidence remains; run marker migration to remove the deprecated marker.']
          : []),
        ...node.issues
      ],
      marker: markerState(),
      physicalLeaf,
      relatedFolders,
      status: classification,
      yaml: yamlState(),
      ...(binding && !invalid && !conflict && !node.covered
        ? { bindingNote: binding.relativePath, expectedFolder: expected.get(binding.relativePath) ?? '', uuid: binding.uuid }
        : {})
    };
    node.evidence.explanations.unshift(...(['exact', 'yaml', 'marker'] as const).map((tag) => `${tag}: ${evidenceExplanation(node, tag)}`));
    node.total = physicalLeaf ? 1 : 0;
    node.descendantIssues = 0;
  }
  for (const node of tree) {
    enrich(node);
    yield;
  }
  const ordered = [...tree].sort((a, b) => b.segments.length - a.segments.length);
  yield* markNestedParents(ordered, nodes, markers, root);
  for (const node of ordered) {
    const parent = node.id === root ? undefined : nodes.get(node.parent ?? root);
    if (parent) {
      parent.total += node.total;
      parent.descendantIssues += node.descendantIssues + Number(node.issues.length > 0 || node.conflict);
    }
    yield;
  }
  yield* classifyContainers(ordered, nodes, root);
}

/** Bottom-up counts describe descendants without copying their records onto every ancestor. */
function* classifyContainers(ordered: LeafTreeNode[], nodes: Map<string, LeafTreeNode>, root: string): Generator<void, void> {
  const counts = new Map<string, { boundFolders: number; markedFolders: number }>();
  for (const node of ordered) {
    const descendants = counts.get(node.id) ?? { boundFolders: 0, markedFolders: 0 };
    const evidence = node.evidence;
    if (evidence && descendants.markedFolders > 0) {
      evidence.descendants = { ...descendants };
      evidence.explanations.push(descendantMarkerExplanation(node));
      if (['Possible adoption candidate', 'Possible name matches', 'Unassigned folder'].includes(evidence.status)) {
        evidence.status = descendants.boundFolders > 0 ? 'Contains bound subfolders' : 'Contains descendant markers';
      }
    }
    const parent = node.id === root ? undefined : nodes.get(node.parent ?? root);
    if (parent) {
      const aggregate = counts.get(parent.id) ?? { boundFolders: 0, markedFolders: 0 };
      aggregate.markedFolders += descendants.markedFolders + Number(node.markers.length > 0);
      aggregate.boundFolders += descendants.boundFolders + Number(hasObservedBinding(node));
      counts.set(parent.id, aggregate);
    }
    yield;
  }
}

function hasConflict(existing: boolean, invalid: boolean, conflict: boolean): boolean {
  return existing || invalid || conflict;
}

function hasNestedBinding(covered: boolean, markers: AuditSnapshot['markers']): boolean {
  return covered && markers.some((marker) => marker.status === 'valid');
}
function isInvalidMarker(marker: AuditSnapshot['markers'][number]): boolean {
  return marker.status !== 'valid' && marker.status !== 'unchecked-marker';
}
/** Only observed valid markers propagate overlap; gaps and ordinary containers do not. */
function* markNestedParents(
  ordered: LeafTreeNode[],
  nodes: Map<string, LeafTreeNode>,
  markers: Map<string, AuditSnapshot['markers']>,
  root: string
): Generator<void, void> {
  const descendants = new Set<string>();
  for (const node of ordered) {
    const valid = markers.get(node.id)?.some((marker) => marker.status === 'valid') ?? false;
    if (valid && descendants.has(node.id) && node.evidence) {
      node.conflict = true;
      node.evidence.status = 'Identity conflict';
      node.evidence.explanations.push('This folder contains a valid marker above another marked folder.');
      delete node.evidence.bindingNote;
      delete node.evidence.expectedFolder;
      delete node.evidence.uuid;
    }
    const parent = node.id === root ? undefined : nodes.get(node.parent ?? root);
    if (parent && (valid || descendants.has(node.id))) {
      descendants.add(parent.id);
    }
    yield;
  }
}
function nestedBindingExplanations(nested: boolean): string[] {
  return nested ? ['This folder contains a valid marker beneath another marked folder.'] : [];
}

function presence(found: boolean, checked: boolean): EvidenceState {
  if (found) {
    return 'present';
  }
  return checked ? 'absent' : 'unchecked';
}

/** Directories or links named like markers have no parsed marker record. */
function* unverifiedMarkerFolders(scan: AuditSnapshot): Generator<void, Set<string>> {
  const unsafe = new Set<string>();
  for (const issue of scan.issues) {
    if (issue.kind === 'marker' || issue.location.toLowerCase().endsWith('.exnf')) {
      unsafe.add(path.dirname(issue.location));
    }
    yield;
  }
  for (const folder of scan.folders) {
    if (folder.toLowerCase().endsWith('.exnf')) {
      unsafe.add(path.dirname(folder));
    }
    yield;
  }
  return unsafe;
}
