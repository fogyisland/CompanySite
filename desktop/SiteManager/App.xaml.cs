using System.Windows;
using System.Windows.Threading;
using SiteManager.Data;
using SiteManager.Services;
using SiteManager.ViewModels;
using SiteManager.Views;

namespace SiteManager;

/// <summary>应用入口：先登录，登录成功后进入主窗口。</summary>
public partial class App : Application
{
    /// <summary>本地稿库（整个进程共用一份）。</summary>
    public static LocalStore Store { get; private set; } = null!;

    /// <summary>与网站通信的客户端。</summary>
    public static SiteApiClient Api { get; private set; } = null!;

    /// <summary>同步服务。</summary>
    public static SyncService Sync { get; private set; } = null!;

    protected override void OnStartup(StartupEventArgs e)
    {
        base.OnStartup(e);

        // 登录窗口关闭时主窗口还没建：默认的 OnLastWindowClose 会让进程在
        // 「登录成功 → 关登录窗 → 还没开主窗」的间隙里直接退出。
        // 所以先由代码自己掌控退出时机，主窗口就绪后再切回 OnMainWindowClose。
        ShutdownMode = ShutdownMode.OnExplicitShutdown;

        Store = new LocalStore();
        Api = new SiteApiClient();
        Sync = new SyncService(Store, Api);

        // 主题：恢复上次选择（默认深色）。必须在建窗之前应用，登录窗口才会用对颜色。
        ThemeManager.Apply(Store.GetSetting("theme"));

        // 界面自检模式：--shot <输出路径> [站点地址] [账号] [密码]
        // 给了账号密码就登录后截主界面，否则截登录窗口。
        // 渲染窗口内容后退出，供自动化核对界面（不依赖桌面是否被遮挡）。
        var shotIndex = Array.IndexOf(e.Args, "--shot");
        var shotPath = shotIndex >= 0 && shotIndex + 1 < e.Args.Length ? e.Args[shotIndex + 1] : null;
        var shotSite = shotIndex >= 0 && shotIndex + 2 < e.Args.Length ? e.Args[shotIndex + 2] : null;
        var shotAccount = shotIndex >= 0 && shotIndex + 3 < e.Args.Length ? e.Args[shotIndex + 3] : null;
        var shotPassword = shotIndex >= 0 && shotIndex + 4 < e.Args.Length ? e.Args[shotIndex + 4] : null;

        // 同步自检模式：--sync-test <站点地址> <账号> <密码>
        // 登录后逐类拉取并打印结果，用来验证接口契约与字段映射是否正确。
        var syncIndex = Array.IndexOf(e.Args, "--sync-test");
        if (syncIndex >= 0)
        {
            var site = syncIndex + 1 < e.Args.Length ? e.Args[syncIndex + 1] : "http://127.0.0.1:15000";
            var account = syncIndex + 2 < e.Args.Length ? e.Args[syncIndex + 2] : string.Empty;
            var password = syncIndex + 3 < e.Args.Length ? e.Args[syncIndex + 3] : string.Empty;

            // 必须在没有 SynchronizationContext 的线程上跑：
            // WPF 的 await 续体会回到调度器线程，在调度器线程上阻塞等待 = 死锁。
            Task.Run(() => RunSyncTestAsync(site, account, password))
                .GetAwaiter()
                .GetResult();
            Shutdown();
            return;
        }

        if (shotPath is not null && shotSite is not null && shotAccount is not null)
        {
            // 登录 → 主界面 → 截图
            Task.Run(() =>
            {
                Api.SetBaseUrl(shotSite);
                return Api.LoginAsync(shotAccount, shotPassword ?? string.Empty);
            })
                .GetAwaiter()
                .GetResult();
        }

        if (!Api.IsAuthenticated)
        {
            var login = new LoginView { DataContext = new LoginViewModel(Api, Store) };
            if (shotPath is not null)
            {
                CaptureLater(login, shotPath);
            }

            login.ShowDialog();

            if (shotPath is not null && !Api.IsAuthenticated)
            {
                // 截图模式：登录窗口已渲染并退出
                return;
            }

            if (!Api.IsAuthenticated)
            {
                // 没登录成功就直接退出：桌面端的所有写操作都要靠会话
                Shutdown();
                return;
            }
        }

        var shell = new ShellView { DataContext = new ShellViewModel(Store, Api, Sync) };
        if (shotPath is not null)
        {
            CaptureLater(shell, shotPath);
        }

        MainWindow = shell;
        ShutdownMode = ShutdownMode.OnMainWindowClose;
        shell.Show();
    }

    /// <summary>
    /// 延迟一小会儿再截图：Loaded 时布局还没稳定，立刻渲染会留白。
    /// </summary>
    private static void CaptureLater(Window window, string path)
    {
        var timer = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(600) };
        timer.Tick += (_, _) =>
        {
            timer.Stop();
            ScreenshotHelper.Capture(window, path);
            window.Close();
            Application.Current.Shutdown();
        };
        window.Loaded += (_, _) => timer.Start();
    }

    /// <summary>
    /// 同步自检：登录 → 逐类拉取 → 打印结果。
    /// 用来在改动接口或字段映射后快速验证，不启动界面。
    /// </summary>
    private static async Task RunSyncTestAsync(string site, string account, string password)
    {
        try
        {
            Api.SetBaseUrl(site);
            await Api.LoginAsync(account, password);
            Console.WriteLine($"登录成功：{Api.BaseUrl} / {account}");

            foreach (var entity in Models.EntityCatalog.All)
            {
                var summary = await Sync.PullAsync(entity);
                Console.WriteLine(
                    $"{entity.Type,-10} 拉取 {summary.Fetched,4} 条 → 新增 {summary.Added,3} 更新 {summary.Updated,3} 冲突 {summary.Conflicts,3}"
                    + (summary.Errors.Count > 0 ? $"  错误: {string.Join(" / ", summary.Errors)}" : string.Empty));
            }

            Console.WriteLine("自检完成。");
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"自检失败：{ex.Message}");
            Environment.ExitCode = 1;
        }
    }
}
