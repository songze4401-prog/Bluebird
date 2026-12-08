using System.Collections.ObjectModel;
using Bluebird.Desktop.Models;
using Bluebird.Desktop.Services;
using CommunityToolkit.Mvvm.ComponentModel;
using CommunityToolkit.Mvvm.Input;

namespace Bluebird.Desktop.ViewModels;

public sealed partial class FilesViewModel : ObservableObject
{
    private readonly AppServices _services;
    private string? _version;
    private string? _editingPath;

    [ObservableProperty]
    private string _currentPath = ".";

    [ObservableProperty]
    private FileEntryItem? _selectedEntry;

    [ObservableProperty]
    private string _textContent = string.Empty;

    [ObservableProperty]
    private bool _isEditable;

    [ObservableProperty]
    private string _statusText = string.Empty;

    public FilesViewModel(AppServices services) => _services = services;

    public ObservableCollection<FileEntryItem> Entries { get; } = new();

    public bool CanSave => IsEditable && !string.IsNullOrEmpty(_editingPath) && !string.IsNullOrEmpty(_version);

    public bool IsReadOnly => !IsEditable;

    public bool CanGoUp => CurrentPath is not "." and not "";

    public Task InitializeAsync() => LoadAsync(CurrentPath);

    partial void OnIsEditableChanged(bool value)
    {
        OnPropertyChanged(nameof(CanSave));
        OnPropertyChanged(nameof(IsReadOnly));
    }

    partial void OnCurrentPathChanged(string value) => OnPropertyChanged(nameof(CanGoUp));

    [RelayCommand]
    private Task RefreshAsync() => LoadAsync(CurrentPath);

    [RelayCommand]
    private Task GoUpAsync()
    {
        if (!CanGoUp)
        {
            return Task.CompletedTask;
        }

        var segments = CurrentPath.Replace('\\', '/').Split('/', StringSplitOptions.RemoveEmptyEntries);
        var parent = segments.Length <= 1 ? "." : string.Join('/', segments[..^1]);
        return LoadAsync(parent);
    }

    /// <summary>打开选中项：目录 → 进去；文件 → 读文本。</summary>
    [RelayCommand]
    private async Task OpenAsync()
    {
        var entry = SelectedEntry;
        if (entry is null)
        {
            return;
        }

        if (entry.IsDirectory)
        {
            await LoadAsync(entry.Path);
            return;
        }

        await ReadTextAsync(entry.Path);
    }

    [RelayCommand]
    private async Task SaveAsync()
    {
        if (!CanSave)
        {
            return;
        }

        try
        {
            var saved = await _services.Api.PutAsync<WorkspaceSaveResponse>(
                "/workspace/files/text",
                new
                {
                    path = _editingPath,
                    content = TextContent,
                    expectedVersion = _version,
                });

            _version = saved.Version ?? _version;
            StatusText = $"已保存：{_editingPath}";
            OnPropertyChanged(nameof(CanSave));
        }
        catch (ApiException ex) when (ex.Status == 409)
        {
            StatusText = "文件已在编辑期间变化，本次内容没有保存；请重新打开后再改。";
        }
        catch (Exception ex)
        {
            StatusText = $"保存失败：{ex.Message}";
        }
    }

    private async Task LoadAsync(string path)
    {
        try
        {
            var payload = await _services.Api.GetAsync<WorkspaceFilesResponse>(
                $"/workspace/files?path={Uri.EscapeDataString(path)}");

            Entries.Clear();
            foreach (var row in payload.Entries ?? new List<WorkspaceFileEntryDto>())
            {
                if (string.IsNullOrEmpty(row.Name) || string.IsNullOrEmpty(row.Path))
                {
                    continue;
                }

                Entries.Add(new FileEntryItem
                {
                    Path = row.Path,
                    Name = row.Name,
                    IsDirectory = row.Type == "dir",
                    Editable = row.Editable,
                    SizeLabel = row.Type == "dir" ? string.Empty : SizeFormat.ToLabel(row.Size),
                    DateLabel = TimeFormat.ToDate(row.Mtime),
                });
            }

            CurrentPath = string.IsNullOrEmpty(payload.Path) ? path : payload.Path;
            StatusText = payload.Truncated ? "列表被截断（条目过多）" : string.Empty;
        }
        catch (Exception ex)
        {
            StatusText = $"目录读取失败：{ex.Message}";
        }
    }

    private async Task ReadTextAsync(string path)
    {
        try
        {
            var text = await _services.Api.GetAsync<WorkspaceTextResponse>(
                $"/workspace/files/text?path={Uri.EscapeDataString(path)}");

            _editingPath = text.Path ?? path;
            _version = text.Version;
            TextContent = text.Content ?? string.Empty;
            IsEditable = text.Editable;
            StatusText = IsEditable ? $"已打开：{_editingPath}" : $"只读预览：{_editingPath}";
            OnPropertyChanged(nameof(CanSave));
        }
        catch (Exception ex)
        {
            StatusText = $"读取失败：{ex.Message}";
        }
    }
}
