using System.Collections.ObjectModel;
using CommunityToolkit.Mvvm.ComponentModel;
using CommunityToolkit.Mvvm.Input;
using SiteManager.Data;
using SiteManager.Models;
using SiteManager.Services;

namespace SiteManager.ViewModels;

/// <summary>登录窗口的视图模型。</summary>
public sealed partial class LoginViewModel : ObservableObject
{
    private readonly SiteApiClient _api;
    private readonly LocalStore _store;

    [ObservableProperty]
    private string _siteUrl = "https://www.booming.one";

    [ObservableProperty]
    private string _account = string.Empty;

    [ObservableProperty]
    private string _password = string.Empty;

    [ObservableProperty]
    private string _errorMessage = string.Empty;

    [ObservableProperty]
    private bool _isBusy;

    public LoginViewModel(SiteApiClient api, LocalStore store)
    {
        _api = api;
        _store = store;

        var savedUrl = _store.GetSetting("siteUrl");
        if (!string.IsNullOrWhiteSpace(savedUrl))
        {
            _siteUrl = savedUrl;
        }

        _account = _store.GetSetting("account") ?? string.Empty;
    }

    /// <summary>登录成功。</summary>
    public event EventHandler? LoggedIn;

    [RelayCommand]
    private async Task LoginAsync()
    {
        ErrorMessage = string.Empty;

        if (string.IsNullOrWhiteSpace(SiteUrl) || string.IsNullOrWhiteSpace(Account))
        {
            ErrorMessage = "请填写站点地址与账号";
            return;
        }

        IsBusy = true;
        try
        {
            _api.SetBaseUrl(SiteUrl);
            await _api.LoginAsync(Account, Password);

            _store.SetSetting("siteUrl", _api.BaseUrl);
            _store.SetSetting("account", Account);
            _store.SetSetting("lastLoginAt", DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss"));

            Password = string.Empty;
            LoggedIn?.Invoke(this, EventArgs.Empty);
        }
        catch (ApiException ex)
        {
            ErrorMessage = ex.Message;
        }
        catch (Exception ex)
        {
            ErrorMessage = $"登录失败：{ex.Message}";
        }
        finally
        {
            IsBusy = false;
        }
    }
}

/// <summary>侧栏导航项：概览或某一类内容，带数量徽标。</summary>
public sealed partial class NavItemViewModel : ObservableObject
{
    public NavItemViewModel(EntityDef? entity, string? displayName = null, string? icon = null)
    {
        Entity = entity;
        DisplayName = displayName ?? entity?.DisplayName ?? "概览";
        Icon = icon ?? entity?.Icon ?? "🏠";
    }

    /// <summary>对应的内容类型；null 表示「概览」。</summary>
    public EntityDef? Entity { get; }

    public bool IsOverview => Entity is null;

    public string DisplayName { get; }

    public string Icon { get; }

    /// <summary>顶栏里的副标题。</summary>
    public string Subtitle => Entity is null ? "全部内容一览与快捷入口" : $"{Entity.PluralName} · 本地稿库与同步";

    [ObservableProperty]
    private int _totalCount;

    [ObservableProperty]
    private int _pendingCount;

    [ObservableProperty]
    private int _conflictCount;

    [ObservableProperty]
    private int _syncedCount;

    public bool HasPending => PendingCount > 0;

    public bool HasConflict => ConflictCount > 0;

    partial void OnPendingCountChanged(int value) => OnPropertyChanged(nameof(HasPending));

    partial void OnConflictCountChanged(int value) => OnPropertyChanged(nameof(HasConflict));
}

/// <summary>主窗口的视图模型：导航 + 概览统计 + 全局同步。</summary>
public sealed partial class ShellViewModel : ObservableObject
{
    private readonly LocalStore _store;
    private readonly SiteApiClient _api;
    private readonly SyncService _sync;
    private readonly Dictionary<string, EntityListViewModel> _lists = new();

    [ObservableProperty]
    private NavItemViewModel? _selectedNav;

    [ObservableProperty]
    private string _statusMessage = "就绪";

    [ObservableProperty]
    private bool _isSyncing;

    [ObservableProperty]
    private bool _isOverview = true;

    [ObservableProperty]
    private string _accountLabel = string.Empty;

    [ObservableProperty]
    private string _lastSyncLabel = "尚未同步";

    /// <summary>主题切换按钮上的文字（表示点了会切到哪）。</summary>
    [ObservableProperty]
    private string _themeLabel = ThemeManager.ToggleLabel;

    /// <summary>在深色 / 浅色主题之间切换，并记住选择。</summary>
    [RelayCommand]
    private void ToggleTheme()
    {
        ThemeManager.Toggle();
        _store.SetSetting("theme", ThemeManager.Current);
        ThemeLabel = ThemeManager.ToggleLabel;

        // 列表里的状态颜色由转换器按当前主题取色，重新载入让它们重新绑定新画刷
        ReloadAllLists();
    }

    public ShellViewModel(LocalStore store, SiteApiClient api, SyncService sync)
    {
        _store = store;
        _api = api;
        _sync = sync;

        OverviewNav = new NavItemViewModel(null);
        NavItems = new ObservableCollection<NavItemViewModel> { OverviewNav };
        foreach (var entity in EntityCatalog.All)
        {
            NavItems.Add(new NavItemViewModel(entity));
        }

        EntityNavItems = new ObservableCollection<NavItemViewModel>(NavItems.Skip(1));

        var account = store.GetSetting("account");
        AccountLabel = string.IsNullOrEmpty(account) ? api.BaseUrl : $"{account}\n{api.BaseUrl}";

        var lastSync = store.GetSetting("lastSyncAt");
        if (!string.IsNullOrEmpty(lastSync))
        {
            LastSyncLabel = $"上次同步 {lastSync}";
        }

        RefreshCounts();
        _selectedNav = OverviewNav;
    }

    /// <summary>「概览」入口（兼作全局统计的承载）。</summary>
    public NavItemViewModel OverviewNav { get; }

    /// <summary>侧栏全部导航项（概览 + 每一类内容）。</summary>
    public ObservableCollection<NavItemViewModel> NavItems { get; }

    /// <summary>概览页的卡片数据源（不含「概览」自身）。</summary>
    public ObservableCollection<NavItemViewModel> EntityNavItems { get; }

    /// <summary>当前实体的列表视图模型；概览页为 null。</summary>
    public EntityListViewModel? CurrentList { get; private set; }

    /// <summary>是否不是概览页（当前实体列表可见）。</summary>
    public bool IsEntityView => !IsOverview;

    /// <summary>请求打开编辑器（由外壳转给窗口）。</summary>
    public event EventHandler<ContentItem>? ItemEditRequested;

    partial void OnSelectedNavChanged(NavItemViewModel? value)
    {
        if (value is null)
        {
            return;
        }

        if (value.IsOverview)
        {
            IsOverview = true;
            CurrentList = null;
            OnPropertyChanged(nameof(CurrentList));
            OnPropertyChanged(nameof(IsEntityView));
            return;
        }

        var entity = value.Entity!;
        if (!_lists.TryGetValue(entity.Type, out var list))
        {
            list = new EntityListViewModel(entity, _store, _api, _sync);
            list.StatusChanged += OnListStatusChanged;
            list.SyncCompleted += OnListSyncCompleted;
            list.EditRequested += (_, item) => ItemEditRequested?.Invoke(this, item);
            _lists[entity.Type] = list;
        }

        CurrentList = list;
        IsOverview = false;
        OnPropertyChanged(nameof(CurrentList));
        OnPropertyChanged(nameof(IsEntityView));
    }

    private void OnListStatusChanged(string message)
    {
        StatusMessage = message;
        RefreshCounts();
    }

    private void OnListSyncCompleted()
    {
        var now = DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss");
        _store.SetSetting("lastSyncAt", now);
        LastSyncLabel = $"上次同步 {now}";
        RefreshCounts();
    }

    /// <summary>重新统计各类条目数量（侧栏徽标 + 概览卡片）。</summary>
    public void RefreshCounts()
    {
        int total = 0, pending = 0, conflicts = 0, synced = 0;

        foreach (var nav in NavItems)
        {
            if (nav.IsOverview)
            {
                continue;
            }

            var items = _store.LoadItems(nav.Entity!.Type);
            var alive = items.Where(i => i.Sync != SyncStatus.Deleted).ToList();

            nav.TotalCount = alive.Count;
            nav.PendingCount = items.Count(i => i.IsDirty);
            nav.ConflictCount = items.Count(i => i.Sync == SyncStatus.Conflict);
            nav.SyncedCount = alive.Count(i => i.Sync == SyncStatus.Synced);

            total += nav.TotalCount;
            pending += nav.PendingCount;
            conflicts += nav.ConflictCount;
            synced += nav.SyncedCount;
        }

        OverviewNav.TotalCount = total;
        OverviewNav.PendingCount = pending;
        OverviewNav.ConflictCount = conflicts;
        OverviewNav.SyncedCount = synced;
    }

    /// <summary>重新载入所有已打开的列表（全部拉取 / 全部推送、编辑窗关闭后用）。</summary>
    public void ReloadAllLists()
    {
        foreach (var list in _lists.Values)
        {
            list.Reload();
        }

        RefreshCounts();
    }

    /// <summary>跳到某一类内容（概览卡片点击）。</summary>
    [RelayCommand]
    private void GoToEntity(NavItemViewModel? nav)
    {
        if (nav is not null)
        {
            SelectedNav = nav;
        }
    }

    /// <summary>拉取全部实体。</summary>
    [RelayCommand]
    private async Task PullAllAsync()
    {
        if (IsSyncing)
        {
            return;
        }

        IsSyncing = true;
        var added = 0;
        var updated = 0;
        var conflicts = 0;
        var firstError = string.Empty;

        try
        {
            foreach (var nav in NavItems.Where(n => !n.IsOverview))
            {
                var entity = nav.Entity!;
                StatusMessage = $"正在拉取{entity.PluralName}…";
                var summary = await _sync.PullAsync(entity, new Progress<string>(m => StatusMessage = m));
                added += summary.Added;
                updated += summary.Updated;
                conflicts += summary.Conflicts;
                if (firstError.Length == 0 && summary.Errors.Count > 0)
                {
                    firstError = $"{entity.PluralName}：{summary.Errors[0]}";
                }
            }

            ReloadAllLists();

            var now = DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss");
            _store.SetSetting("lastSyncAt", now);
            LastSyncLabel = $"上次同步 {now}";

            StatusMessage = firstError.Length > 0
                ? $"全部拉取完成（有错误）：{firstError}"
                : $"全部拉取完成：新增 {added}，更新 {updated}，冲突 {conflicts}";
        }
        finally
        {
            IsSyncing = false;
        }
    }

    /// <summary>推送全部实体。</summary>
    [RelayCommand]
    private async Task PushAllAsync()
    {
        if (IsSyncing)
        {
            return;
        }

        IsSyncing = true;
        var pushed = 0;
        var skipped = 0;
        var firstError = string.Empty;

        try
        {
            foreach (var nav in NavItems.Where(n => !n.IsOverview))
            {
                var entity = nav.Entity!;
                StatusMessage = $"正在推送{entity.PluralName}…";
                var summary = await _sync.PushAsync(entity, new Progress<string>(m => StatusMessage = m));
                pushed += summary.Pushed;
                skipped += summary.Skipped;
                if (firstError.Length == 0 && summary.Errors.Count > 0)
                {
                    firstError = $"{entity.PluralName}：{summary.Errors[0]}";
                }
            }

            ReloadAllLists();

            var now = DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss");
            _store.SetSetting("lastSyncAt", now);
            LastSyncLabel = $"上次同步 {now}";

            StatusMessage = firstError.Length > 0
                ? $"全部推送完成：已推送 {pushed}，跳过 {skipped}；{firstError}"
                : $"全部推送完成：已推送 {pushed}，跳过 {skipped}";
        }
        finally
        {
            IsSyncing = false;
        }
    }
}