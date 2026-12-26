using System.Windows;
using System.Windows.Media;

namespace SiteManager.Services;

/// <summary>
/// 主题（深色 / 浅色）管理：切换 Themes/Dark.xaml 与 Themes/Light.xaml。
///
/// 所有界面颜色都通过 DynamicResource 引用画刷键，所以替换合并字典后
/// 已经打开的窗口会立即跟着变色，不用重启。
/// </summary>
public static class ThemeManager
{
    public const string Dark = "dark";
    public const string Light = "light";

    /// <summary>当前主题（"dark" 或 "light"）。</summary>
    public static string Current { get; private set; } = Dark;

    /// <summary>当前是否深色主题。</summary>
    public static bool IsDark => Current == Dark;

    /// <summary>切换按钮上显示的文字（表示「点了会切到哪」）。</summary>
    public static string ToggleLabel => IsDark ? "☀ 浅色" : "🌙 深色";

    /// <summary>主题变化通知（标题栏等原生部分靠它刷新）。</summary>
    public static event Action? ThemeChanged;

    /// <summary>应用主题：传 "light" 切到白色主题，其余一律按深色处理。</summary>
    public static void Apply(string? theme)
    {
        var normalized = string.Equals(theme, Light, StringComparison.OrdinalIgnoreCase) ? Light : Dark;
        var resources = Application.Current?.Resources;
        if (resources is not null)
        {
            var fileName = normalized == Light ? "Light.xaml" : "Dark.xaml";
            var replacement = new ResourceDictionary
            {
                Source = new Uri($"Themes/{fileName}", UriKind.Relative)
            };

            var dictionaries = resources.MergedDictionaries;
            var index = -1;
            for (var i = 0; i < dictionaries.Count; i++)
            {
                var source = dictionaries[i].Source?.OriginalString ?? string.Empty;
                if (source.EndsWith("Dark.xaml", StringComparison.OrdinalIgnoreCase)
                    || source.EndsWith("Light.xaml", StringComparison.OrdinalIgnoreCase))
                {
                    index = i;
                    break;
                }
            }

            if (index >= 0)
            {
                dictionaries[index] = replacement;
            }
            else
            {
                // 主题字典必须排在最前面：后面的 Common.xaml / 视图里的 DynamicResource 会按查找顺序解析
                dictionaries.Insert(0, replacement);
            }
        }

        var changed = !string.Equals(Current, normalized, StringComparison.OrdinalIgnoreCase);
        Current = normalized;
        if (changed)
        {
            ThemeChanged?.Invoke();
        }
    }

    /// <summary>在深色 / 浅色之间切换。</summary>
    public static void Toggle() => Apply(IsDark ? Light : Dark);

    /// <summary>按当前主题取画刷（转换器里用；找不到时退回给定颜色）。</summary>
    public static Brush GetBrush(string key, Color fallback)
    {
        if (Application.Current?.TryFindResource(key) is Brush brush)
        {
            return brush;
        }

        return new SolidColorBrush(fallback);
    }
}