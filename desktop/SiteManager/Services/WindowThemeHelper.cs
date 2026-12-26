using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Interop;

namespace SiteManager.Services;

/// <summary>
/// 让 Windows 原生标题栏跟着主题变色。
///
/// WPF 不接管标题栏：深色主题下标题栏默认还是白的、文字是黑的，很违和。
/// 调 dwmapi 的 DWMWA_USE_IMMERSIVE_DARK_MODE 可以让系统把标题栏画成深色 / 浅色。
/// </summary>
public static class WindowThemeHelper
{
    private const int DwmwaUseImmersiveDarkMode = 20;
    private const int DwmwaUseImmersiveDarkModeOld = 19;

    [DllImport("dwmapi.dll")]
    private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attribute, ref int value, int size);

    /// <summary>按当前主题刷新窗口标题栏颜色（句柄未创建时直接跳过）。</summary>
    public static void Apply(Window window)
    {
        var handle = new WindowInteropHelper(window).Handle;
        if (handle == IntPtr.Zero)
        {
            return;
        }

        var dark = ThemeManager.IsDark ? 1 : 0;
        _ = DwmSetWindowAttribute(handle, DwmwaUseImmersiveDarkMode, ref dark, sizeof(int));
        _ = DwmSetWindowAttribute(handle, DwmwaUseImmersiveDarkModeOld, ref dark, sizeof(int));
    }

    /// <summary>窗口句柄就绪时应用一次，之后主题切换时也自动刷新。</summary>
    public static void Attach(Window window)
    {
        window.SourceInitialized += (_, _) => Apply(window);

        // 主题切换时已打开的窗口标题栏也要跟着变；窗口关闭时解除订阅，避免泄漏
        void OnThemeChanged()
        {
            if (window.IsLoaded)
            {
                Apply(window);
            }
        }

        ThemeManager.ThemeChanged += OnThemeChanged;
        window.Closed += (_, _) => ThemeManager.ThemeChanged -= OnThemeChanged;

        if (window.IsLoaded)
        {
            Apply(window);
        }
    }
}