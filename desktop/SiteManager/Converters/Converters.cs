using System.Globalization;
using System.Windows;
using System.Windows.Data;

namespace SiteManager.Converters;

/// <summary>true → false，false → true。</summary>
public sealed class InverseBoolConverter : IValueConverter
{
    public object Convert(object? value, Type targetType, object? parameter, CultureInfo culture)
        => value is bool flag ? !flag : true;

    public object ConvertBack(object? value, Type targetType, object? parameter, CultureInfo culture)
        => value is bool flag ? !flag : true;
}

/// <summary>bool → Visibility（true=Visible，false=Collapsed）。</summary>
public sealed class BoolToVisibilityConverter : IValueConverter
{
    public object Convert(object? value, Type targetType, object? parameter, CultureInfo culture)
        => value is bool flag && flag ? Visibility.Visible : Visibility.Collapsed;

    public object ConvertBack(object? value, Type targetType, object? parameter, CultureInfo culture)
        => value is Visibility visibility && visibility == Visibility.Visible;
}

/// <summary>字符串 → Visibility（空字符串=Collapsed）。</summary>
public sealed class StringToVisibilityConverter : IValueConverter
{
    public object Convert(object? value, Type targetType, object? parameter, CultureInfo culture)
        => string.IsNullOrWhiteSpace(value as string) ? Visibility.Collapsed : Visibility.Visible;

    public object ConvertBack(object? value, Type targetType, object? parameter, CultureInfo culture)
        => string.Empty;
}

/// <summary>数量 → Visibility（0 = Collapsed，其余 Visible）。</summary>
public sealed class CountToVisibilityConverter : IValueConverter
{
    public object Convert(object? value, Type targetType, object? parameter, CultureInfo culture)
        => value is int count && count == 0 ? Visibility.Visible : Visibility.Collapsed;

    public object ConvertBack(object? value, Type targetType, object? parameter, CultureInfo culture)
        => Binding.DoNothing;
}

/// <summary>按同步状态给出颜色：已同步=次要文字色、待推送=橙、冲突/待删除=红（跟随当前主题）。</summary>
public sealed class SyncStatusToBrushConverter : IValueConverter
{
    public object Convert(object? value, Type targetType, object? parameter, CultureInfo culture)
    {
        var name = value?.ToString() ?? string.Empty;
        return name switch
        {
            "Conflict" or "Deleted" => SiteManager.Services.ThemeManager.GetBrush(
                "DangerBrush", System.Windows.Media.Color.FromRgb(0xf8, 0x51, 0x49)),
            "Modified" or "LocalOnly" => SiteManager.Services.ThemeManager.GetBrush(
                "WarningBrush", System.Windows.Media.Color.FromRgb(0xd2, 0x99, 0x22)),
            _ => SiteManager.Services.ThemeManager.GetBrush(
                "TextMutedBrush", System.Windows.Media.Color.FromRgb(0x8b, 0x94, 0x9e))
        };
    }

    public object ConvertBack(object? value, Type targetType, object? parameter, CultureInfo culture)
        => Binding.DoNothing;
}

/// <summary>空字符串 → Visible（占位提示用）。</summary>
public sealed class EmptyStringToVisibilityConverter : IValueConverter
{
    public object Convert(object? value, Type targetType, object? parameter, CultureInfo culture)
        => string.IsNullOrWhiteSpace(value as string) ? Visibility.Visible : Visibility.Collapsed;

    public object ConvertBack(object? value, Type targetType, object? parameter, CultureInfo culture)
        => Binding.DoNothing;
}

/// <summary>值（转成字符串）与参数相等 → Visible。用来按状态显示/隐藏按钮。</summary>
public sealed class EqualsToVisibilityConverter : IValueConverter
{
    public object Convert(object? value, Type targetType, object? parameter, CultureInfo culture)
        => string.Equals(value?.ToString(), parameter?.ToString(), StringComparison.OrdinalIgnoreCase)
            ? Visibility.Visible
            : Visibility.Collapsed;

    public object ConvertBack(object? value, Type targetType, object? parameter, CultureInfo culture)
        => Binding.DoNothing;
}

/// <summary>值（转成字符串）与参数不等 → Visible（用于「非某状态时显示」）。</summary>
public sealed class NotEqualsToVisibilityConverter : IValueConverter
{
    public object Convert(object? value, Type targetType, object? parameter, CultureInfo culture)
        => string.Equals(value?.ToString(), parameter?.ToString(), StringComparison.OrdinalIgnoreCase)
            ? Visibility.Collapsed
            : Visibility.Visible;

    public object ConvertBack(object? value, Type targetType, object? parameter, CultureInfo culture)
        => Binding.DoNothing;
}

/// <summary>发布状态 → 中文（published=已发布，draft=草稿）。</summary>
public sealed class StatusToTextConverter : IValueConverter
{
    public object Convert(object? value, Type targetType, object? parameter, CultureInfo culture)
        => (value?.ToString() ?? string.Empty) switch
        {
            "published" => "已发布",
            "draft" => "草稿",
            var other => other
        };

    public object ConvertBack(object? value, Type targetType, object? parameter, CultureInfo culture)
        => Binding.DoNothing;
}

/// <summary>发布状态 → 颜色（已发布=绿，草稿=橙，其余=次要文字色；跟随当前主题）。</summary>
public sealed class StatusToBrushConverter : IValueConverter
{
    public object Convert(object? value, Type targetType, object? parameter, CultureInfo culture)
    {
        var status = value?.ToString() ?? string.Empty;
        return status switch
        {
            "published" => SiteManager.Services.ThemeManager.GetBrush(
                "SuccessBrush", System.Windows.Media.Color.FromRgb(0x3f, 0xb9, 0x50)),
            "draft" => SiteManager.Services.ThemeManager.GetBrush(
                "WarningBrush", System.Windows.Media.Color.FromRgb(0xd2, 0x99, 0x22)),
            _ => SiteManager.Services.ThemeManager.GetBrush(
                "TextMutedBrush", System.Windows.Media.Color.FromRgb(0x8b, 0x94, 0x9e))
        };
    }

    public object ConvertBack(object? value, Type targetType, object? parameter, CultureInfo culture)
        => Binding.DoNothing;
}
