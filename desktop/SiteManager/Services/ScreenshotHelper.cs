using System.IO;
using System.Windows;
using System.Windows.Media;
using System.Windows.Media.Imaging;

namespace SiteManager.Services;

/// <summary>
/// 把窗口渲染成 PNG。
///
/// 用途：界面自检 —— PrintWindow / CopyFromScreen 都会被窗口遮挡、缩放、
/// 其它置顶窗口影响，而 RenderTargetBitmap 直接渲染可视树，结果稳定可复现。
/// </summary>
public static class ScreenshotHelper
{
    /// <summary>渲染窗口并保存为 PNG。</summary>
    /// <param name="window">目标窗口。</param>
    /// <param name="path">输出路径（.png）。</param>
    /// <returns>实际写入的路径；失败时返回 null。</returns>
    public static string? Capture(Window window, string path)
    {
        try
        {
            var width = (int)Math.Max(1, window.ActualWidth);
            var height = (int)Math.Max(1, window.ActualHeight);

            var bitmap = new RenderTargetBitmap(width, height, 96, 96, PixelFormats.Pbgra32);
            bitmap.Render(window);

            var encoder = new PngBitmapEncoder();
            encoder.Frames.Add(BitmapFrame.Create(bitmap));

            var folder = Path.GetDirectoryName(path);
            if (!string.IsNullOrEmpty(folder))
            {
                Directory.CreateDirectory(folder);
            }

            using var stream = File.Create(path);
            encoder.Save(stream);
            return path;
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"截图失败：{ex.Message}");
            return null;
        }
    }
}
