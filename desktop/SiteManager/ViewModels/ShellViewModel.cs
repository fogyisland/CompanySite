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

/// <summary>主窗口的视图模型：导航 + 全局同步。</summary>
public sealed partial class ShellViewModel : ObservableObject
{
    private readonly LocalStore _store;
    private readonly SiteApiClient _api;
    private readonly SyncService _sync;

    [ObservableProperty]
    private EntityDef? _currentEntity;

    [ObservableProperty]
    private string _statusMessage = "就绪";

    [ObservableProperty]
    private bool _isSyncing;

    [ObservableProperty]
    private string _accountLabel = string.Empty;

    public ShellViewModel(LocalStore store, SiteApiClient api, SyncService sync)
    {
        _store = store;
        _api = api;
        _sync = sync;

        Entities = new ObservableCollection<EntityDef>(EntityCatalog.All);
        _currentEntity = Entities.FirstOrDefault();

        var account = store.GetSetting("account");
        var siteUrl = api.BaseUrl;
        AccountLabel = string.IsNullOrEmpty(account) ? siteUrl : $"{account} · {siteUrl}";
    }

    /// <summary>可管理的实体。</summary>
    public ObservableCollection<EntityDef> Entities { get; }

    /// <summary>当前实体的列表视图模型。</summary>
    public EntityListViewModel? CurrentList { get; private set; }

    /// <summary>请求打开编辑器（由外壳转给窗口）。</summary>
    public event EventHandler<ContentItem>? ItemEditRequested;

    partial void OnCurrentEntityChanged(EntityDef? value)
    {
        if (value is null)
        {
            return;
        }

        var list = new EntityListViewModel(value, _store, _api, _sync);
        list.StatusChanged += message => StatusMessage = message;
        list.EditRequested += (_, item) => ItemEditRequested?.Invoke(this, item);

        CurrentList = list;
        OnPropertyChanged(nameof(CurrentList));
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
        try
        {
            foreach (var entity in Entities)
            {
                StatusMessage = $"正在拉取{entity.PluralName}…";
                var summary = await _sync.PullAsync(entity, new Progress<string>(m => StatusMessage = m));
                if (summary.Errors.Count > 0)
                {
                    StatusMessage = $"{entity.PluralName}：{summary.Errors[0]}";
                }
            }

            CurrentList?.Reload();
            StatusMessage = "全部拉取完成";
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
        try
        {
            foreach (var entity in Entities)
            {
                StatusMessage = $"正在推送{entity.PluralName}…";
                var summary = await _sync.PushAsync(entity, new Progress<string>(m => StatusMessage = m));
                if (summary.Errors.Count > 0)
                {
                    StatusMessage = $"{entity.PluralName}：{summary.Errors[0]}";
                }
            }

            CurrentList?.Reload();
            StatusMessage = "全部推送完成";
        }
        finally
        {
            IsSyncing = false;
        }
    }
}
