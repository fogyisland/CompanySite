using System.Collections.ObjectModel;
using CommunityToolkit.Mvvm.ComponentModel;
using CommunityToolkit.Mvvm.Input;
using SiteManager.Data;
using SiteManager.Models;
using SiteManager.Services;

namespace SiteManager.ViewModels;

/// <summary>某一类内容的列表（本地稿库 + 拉取 / 推送）。</summary>
public sealed partial class EntityListViewModel : ObservableObject
{
    private readonly LocalStore _store;
    private readonly SiteApiClient _api;
    private readonly SyncService _sync;

    [ObservableProperty]
    private string _searchText = string.Empty;

    [ObservableProperty]
    private bool _isBusy;

    [ObservableProperty]
    private string _statusMessage = string.Empty;

    public EntityListViewModel(EntityDef definition, LocalStore store, SiteApiClient api, SyncService sync)
    {
        Definition = definition;
        _store = store;
        _api = api;
        _sync = sync;

        AllItems = new ObservableCollection<ContentItem>();
        Items = new ObservableCollection<ContentItem>();
        Reload();
    }

    /// <summary>实体定义。</summary>
    public EntityDef Definition { get; }

    /// <summary>本地全部条目。</summary>
    public ObservableCollection<ContentItem> AllItems { get; }

    /// <summary>按搜索过滤后的条目。</summary>
    public ObservableCollection<ContentItem> Items { get; }

    /// <summary>状态变化通知（冒泡给外壳）。</summary>
    public event Action<string>? StatusChanged;

    /// <summary>请求打开编辑器。</summary>
    public event EventHandler<ContentItem>? EditRequested;

    /// <summary>待推送条数。</summary>
    public int PendingCount => AllItems.Count(i => i.IsDirty);

    /// <summary>冲突条数。</summary>
    public int ConflictCount => AllItems.Count(i => i.Sync == SyncStatus.Conflict);

    /// <summary>重新从本地库载入。</summary>
    public void Reload()
    {
        AllItems.Clear();
        foreach (var item in _store.LoadItems(Definition.Type))
        {
            AllItems.Add(item);
        }

        ApplyFilter();
        OnPropertyChanged(nameof(PendingCount));
        OnPropertyChanged(nameof(ConflictCount));
    }

    partial void OnSearchTextChanged(string value) => ApplyFilter();
    private void ApplyFilter()
    {
        Items.Clear();
        var keyword = (SearchText ?? string.Empty).Trim();
        foreach (var item in AllItems)
        {
            if (keyword.Length == 0 || Matches(item, keyword))
            {
                Items.Add(item);
            }
        }
    }

    private bool Matches(ContentItem item, string keyword)
    {
        if (item.Title.Contains(keyword, StringComparison.OrdinalIgnoreCase) ||
            item.Slug.Contains(keyword, StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }

        return item.Values.Values.Any(v =>
            v is not null && v.Contains(keyword, StringComparison.OrdinalIgnoreCase));
    }

    /// <summary>新建一条本地草稿（尚未推送）。</summary>
    [RelayCommand]
    private void CreateNew()
    {
        var item = new ContentItem
        {
            EntityType = Definition.Type,
            LocalId = Guid.NewGuid().ToString("N"),
            Sync = SyncStatus.LocalOnly,
            LocalUpdatedAt = DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss")
        };

        if (!string.IsNullOrEmpty(Definition.TitleField))
        {
            item.Values[Definition.TitleField] = string.Empty;
        }

        _store.Save(item);
        AllItems.Add(item);
        ApplyFilter();
        OnPropertyChanged(nameof(PendingCount));
        EditRequested?.Invoke(this, item);
    }

    /// <summary>打开编辑器。</summary>
    [RelayCommand]
    private void Edit(ContentItem? item)
    {
        if (item is not null)
        {
            EditRequested?.Invoke(this, item);
        }
    }

    /// <summary>删除本地条目（已同步的会标记为「待删除」，推送后才真正删）。</summary>
    [RelayCommand]
    private void Delete(ContentItem? item)
    {
        if (item is null)
        {
            return;
        }

        if (string.IsNullOrEmpty(item.RemoteId))
        {
            _store.Remove(Definition.Type, item.LocalId);
        }
        else
        {
            item.Sync = SyncStatus.Deleted;
            _store.Save(item);
        }

        AllItems.Remove(item);
        ApplyFilter();
        OnPropertyChanged(nameof(PendingCount));
        StatusChanged?.Invoke($"已标记删除：{item.Title}");
    }

    /// <summary>冲突裁决：用服务器版本覆盖本地。</summary>
    [RelayCommand]
    private async Task UseServerVersionAsync(ContentItem? item)
    {
        if (item is null || string.IsNullOrEmpty(item.RemoteId))
        {
            return;
        }

        IsBusy = true;
        try
        {
            var summary = await _sync.PullAsync(Definition, new Progress<string>(m => StatusMessage = m));
            Reload();
            StatusChanged?.Invoke($"已用服务器版本覆盖（{summary.Updated} 条更新）");
        }
        catch (Exception ex)
        {
            StatusChanged?.Invoke($"覆盖失败：{ex.Message}");
        }
        finally
        {
            IsBusy = false;
        }
    }

    /// <summary>从服务器拉取这一类内容。</summary>
    [RelayCommand]
    private async Task PullAsync()
    {
        if (IsBusy)
        {
            return;
        }

        IsBusy = true;
        try
        {
            var summary = await _sync.PullAsync(Definition, new Progress<string>(m => StatusMessage = m));
            Reload();
            var message = summary.Errors.Count > 0
                ? $"{Definition.PluralName}：{summary.Errors[0]}"
                : $"{Definition.PluralName}：新增 {summary.Added}，更新 {summary.Updated}，冲突 {summary.Conflicts}";
            StatusMessage = message;
            StatusChanged?.Invoke(message);
        }
        catch (Exception ex)
        {
            StatusMessage = $"拉取失败：{ex.Message}";
            StatusChanged?.Invoke(StatusMessage);
        }
        finally
        {
            IsBusy = false;
        }
    }

    /// <summary>把本地改动推送到服务器。</summary>
    [RelayCommand]
    private async Task PushAsync()
    {
        if (IsBusy)
        {
            return;
        }

        IsBusy = true;
        try
        {
            var summary = await _sync.PushAsync(Definition, new Progress<string>(m => StatusMessage = m));
            Reload();
            var message = summary.Errors.Count > 0
                ? $"{Definition.PluralName}：{summary.Errors[0]}"
                : $"{Definition.PluralName}：已推送 {summary.Pushed} 条，跳过 {summary.Skipped} 条";
            StatusMessage = message;
            StatusChanged?.Invoke(message);
        }
        catch (Exception ex)
        {
            StatusMessage = $"推送失败：{ex.Message}";
            StatusChanged?.Invoke(StatusMessage);
        }
        finally
        {
            IsBusy = false;
        }
    }

    /// <summary>发布（已同步的条目才能发布）。</summary>
    [RelayCommand]
    private async Task PublishAsync(ContentItem? item)
    {
        if (item is null || string.IsNullOrEmpty(item.RemoteId) || !Definition.SupportsPublish)
        {
            return;
        }

        IsBusy = true;
        try
        {
            await _api.PostAsync(
                Definition.PublishEndpoint!.Replace("{id}", Uri.EscapeDataString(item.RemoteId)),
                new { });
            StatusChanged?.Invoke($"已发布：{item.Title}");
            await PullAsync();
        }
        catch (ApiException ex)
        {
            StatusChanged?.Invoke($"发布失败：{ex.Message}");
        }
        finally
        {
            IsBusy = false;
        }
    }

    /// <summary>撤稿。</summary>
    [RelayCommand]
    private async Task UnpublishAsync(ContentItem? item)
    {
        if (item is null || string.IsNullOrEmpty(item.RemoteId) || string.IsNullOrEmpty(Definition.UnpublishEndpoint))
        {
            return;
        }

        IsBusy = true;
        try
        {
            await _api.PostAsync(
                Definition.UnpublishEndpoint.Replace("{id}", Uri.EscapeDataString(item.RemoteId)),
                new { });
            StatusChanged?.Invoke($"已撤稿：{item.Title}");
            await PullAsync();
        }
        catch (ApiException ex)
        {
            StatusChanged?.Invoke($"撤稿失败：{ex.Message}");
        }
        finally
        {
            IsBusy = false;
        }
    }
}
