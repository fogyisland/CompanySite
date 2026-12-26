using System.Collections.ObjectModel;
using CommunityToolkit.Mvvm.ComponentModel;
using CommunityToolkit.Mvvm.Input;
using SiteManager.Data;
using SiteManager.Models;
using SiteManager.Services;

namespace SiteManager.ViewModels;

/// <summary>列表筛选方式。</summary>
public enum ItemFilter
{
    /// <summary>全部。</summary>
    All,

    /// <summary>待推送（含本地新建 / 修改 / 待删除 / 冲突）。</summary>
    Pending,

    /// <summary>仅冲突。</summary>
    Conflict,

    /// <summary>仅已同步。</summary>
    Synced
}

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

    [ObservableProperty]
    private ItemFilter _filter = ItemFilter.All;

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

    /// <summary>按搜索 + 筛选过滤后的条目。</summary>
    public ObservableCollection<ContentItem> Items { get; }

    /// <summary>状态变化通知（冒泡给外壳）。</summary>
    public event Action<string>? StatusChanged;

    /// <summary>拉取 / 推送成功（外壳据此刷新「上次同步」）。</summary>
    public event Action? SyncCompleted;

    /// <summary>请求打开编辑器。</summary>
    public event EventHandler<ContentItem>? EditRequested;

    /// <summary>待推送条数。</summary>
    public int PendingCount => AllItems.Count(i => i.IsDirty);

    /// <summary>冲突条数。</summary>
    public int ConflictCount => AllItems.Count(i => i.Sync == SyncStatus.Conflict);

    /// <summary>筛选芯片选中状态。</summary>
    public bool IsFilterAll => Filter == ItemFilter.All;

    public bool IsFilterPending => Filter == ItemFilter.Pending;

    public bool IsFilterConflict => Filter == ItemFilter.Conflict;

    public bool IsFilterSynced => Filter == ItemFilter.Synced;

    /// <summary>空状态提示文字。</summary>
    public string EmptyMessage => AllItems.Count == 0
        ? "还没有内容。点「拉取」从网站取，或点「新建」在本地写一条。"
        : "没有匹配当前筛选或搜索条件的条目。";

    /// <summary>切换筛选。</summary>
    public void SetFilter(ItemFilter filter)
    {
        if (Filter == filter)
        {
            return;
        }

        Filter = filter;
        OnPropertyChanged(nameof(IsFilterAll));
        OnPropertyChanged(nameof(IsFilterPending));
        OnPropertyChanged(nameof(IsFilterConflict));
        OnPropertyChanged(nameof(IsFilterSynced));
        ApplyFilter();
    }

    /// <summary>重新从本地库载入。</summary>
    public void Reload()
    {
        AllItems.Clear();
        foreach (var item in _store.LoadItems(Definition.Type))
        {
            AllItems.Add(item);
        }

        ApplyFilter();
        NotifyCounts();
        OnPropertyChanged(nameof(EmptyMessage));
    }

    private void NotifyCounts()
    {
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
            if (!MatchesFilter(item))
            {
                continue;
            }

            if (keyword.Length == 0 || Matches(item, keyword))
            {
                Items.Add(item);
            }
        }

        OnPropertyChanged(nameof(EmptyMessage));
    }

    private bool MatchesFilter(ContentItem item) => Filter switch
    {
        ItemFilter.Pending => item.IsDirty,
        ItemFilter.Conflict => item.Sync == SyncStatus.Conflict,
        ItemFilter.Synced => item.Sync == SyncStatus.Synced,
        _ => true
    };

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
        NotifyCounts();
        OnPropertyChanged(nameof(EmptyMessage));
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
            AllItems.Remove(item);
            ApplyFilter();
            NotifyCounts();
            OnPropertyChanged(nameof(EmptyMessage));
            StatusChanged?.Invoke($"已删除本地草稿：{item.Title}");
            return;
        }

        item.Sync = SyncStatus.Deleted;
        _store.Save(item);
        // 同步状态不是可观察属性，重新载入让列表行刷新为「待删除」
        Reload();
        StatusChanged?.Invoke($"已标记删除：{item.Title}（点「推送」后从网站删除）");
    }

    /// <summary>撤销「待删除」标记，恢复为待推送的本地版本。</summary>
    [RelayCommand]
    private void Restore(ContentItem? item)
    {
        if (item is null || item.Sync != SyncStatus.Deleted)
        {
            return;
        }

        item.Sync = SyncStatus.Modified;
        _store.Save(item);
        Reload();
        StatusChanged?.Invoke($"已撤销删除：{item.Title}");
    }

    /// <summary>
    /// 冲突裁决：采用服务器版本（丢弃本地改动）。
    /// 有单条接口就直接取那一条；没有就删掉本地副本后整类重新拉取。
    /// </summary>
    [RelayCommand]
    private async Task UseServerVersionAsync(ContentItem? item)
    {
        if (item is null || string.IsNullOrEmpty(item.RemoteId))
        {
            return;
        }

        if (string.IsNullOrEmpty(Definition.ItemEndpoint))
        {
            _store.Remove(Definition.Type, item.LocalId);
            await PullAsync();
            return;
        }

        IsBusy = true;
        try
        {
            var json = await _api.GetAsync(
                Definition.ItemEndpoint.Replace("{id}", Uri.EscapeDataString(item.RemoteId)));
            var incoming = SyncService.MapToLocal(Definition, json, item.RemoteId!);
            incoming.LocalId = item.LocalId;
            incoming.BaseRemoteUpdatedAt = incoming.RemoteUpdatedAt;
            _store.Save(incoming);
            Reload();
            StatusChanged?.Invoke($"已采用服务器版本：{incoming.Title}");
        }
        catch (ApiException ex)
        {
            StatusChanged?.Invoke($"获取服务器版本失败：{ex.Message}");
        }
        finally
        {
            IsBusy = false;
        }
    }

    /// <summary>冲突裁决：保留本地版本（标为待推送，下次推送覆盖服务器）。</summary>
    [RelayCommand]
    private void KeepLocalVersion(ContentItem? item)
    {
        if (item is null)
        {
            return;
        }

        item.Sync = SyncStatus.Modified;
        _store.Save(item);
        Reload();
        StatusChanged?.Invoke($"已保留本地版本：{item.Title}（待推送）");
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

            if (summary.Errors.Count == 0)
            {
                SyncCompleted?.Invoke();
            }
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

            if (summary.Errors.Count == 0 && summary.Pushed > 0)
            {
                SyncCompleted?.Invoke();
            }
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
            IsBusy = false; // PullAsync 自带忙碌守卫，先放开再拉一次拿到最新状态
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
            IsBusy = false; // 同上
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