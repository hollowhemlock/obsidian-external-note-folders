export interface PluginSettings {
  automaticFolderSearch?: boolean;
  dryRunByDefault: boolean;
  externalRootIgnorePatterns: string[];
  externalRootPath: string;
  noteLayout?: 'beside' | 'inside';
  showInheritedNotices?: boolean;
  templateExcludePatterns?: string[];
}

export const DEFAULT_SETTINGS: PluginSettings = {
  automaticFolderSearch: false,
  dryRunByDefault: true,
  externalRootIgnorePatterns: [],
  externalRootPath: '',
  noteLayout: 'beside',
  showInheritedNotices: true,
  templateExcludePatterns: []
};

export function navigationSettings(
  settings: null | Partial<PluginSettings>
): Pick<PluginSettings, 'automaticFolderSearch' | 'noteLayout' | 'showInheritedNotices'> {
  return {
    automaticFolderSearch: settings?.automaticFolderSearch === true,
    noteLayout: settings?.noteLayout === 'inside' ? 'inside' : 'beside',
    showInheritedNotices: settings?.showInheritedNotices !== false
  };
}
