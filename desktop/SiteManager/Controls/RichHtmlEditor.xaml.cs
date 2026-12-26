using System.Globalization;
using System.IO;
using System.Text.Json;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Data;
using System.Windows.Media;
using Microsoft.Web.WebView2.Core;
using SiteManager.Services;

namespace SiteManager.Controls;

/// <summary>
/// 类似 Word 的富文本 HTML 编辑器。
///
/// 上方是 WPF 绘制的工具栏（字体、字号、加粗/斜体/下划线、颜色、高亮、
/// 标题、对齐、列表、缩进、引用、链接、图片、表格、源码），下方用 WebView2
/// 渲染 contenteditable 的「白纸」，正文 HTML 通过 <see cref="Html"/> 双向同步。
///
/// WebView2 运行时缺失或页面加载失败时自动退回普通多行文本框（直接编辑 HTML），
/// 保证文章仍可编辑，不会卡死。
/// </summary>
public partial class RichHtmlEditor : UserControl
{
    private const string VirtualHostName = "editor.local";
    private const string EditorUrl = "https://editor.local/editor.html";

    private static readonly string[] TextColors =
    {
        "#1f2328", "#57606a", "#8c959f", "#ffffff", "#c9d1d9",
        "#cf222e", "#bf3989", "#8250df", "#0969da", "#1a7f37",
        "#9a6700", "#d29922", "#f85149", "#ff7b72", "#f0883e",
        "#ffa657", "#d2a8ff", "#bc8cff", "#79c0ff", "#58a6ff",
        "#7ee787"
    };

    private static readonly string[] HighlightColors =
    {
        "transparent", "#fff8c5", "#ffe8a3", "#ffd8b5", "#ffcecb",
        "#ffc1c1", "#dafbe1", "#b6f0c2", "#ddf4ff", "#b6e3ff",
        "#fbefff", "#e2d4ff", "#eaeef2", "#d0d7de"
    };

    /// <summary>正文 HTML（与字段的 TextValue 双向绑定）。</summary>
    public static readonly DependencyProperty HtmlProperty = DependencyProperty.Register(
        nameof(Html),
        typeof(string),
        typeof(RichHtmlEditor),
        new FrameworkPropertyMetadata(
            string.Empty,
            FrameworkPropertyMetadataOptions.BindsTwoWayByDefault,
            OnHtmlChanged));

    /// <summary>编辑器里按 Ctrl+S 时触发（WebView2 抢走焦点，窗口级快捷键收不到）。</summary>
    public event EventHandler? SaveRequested;

    /// <summary>编辑器里按 Ctrl+Shift+S 时触发。</summary>
    public event EventHandler? SaveAndPushRequested;

    private CoreWebView2? _core;
    private bool _isReady;
    private bool _isFallback;
    private bool _isInitialized;
    private bool _isApplyingFromEditor;
    private bool _isSyncingToolbar;
    private string? _pendingHtml;

    /// <summary>当前绑定的正文 HTML。</summary>
    public string Html
    {
        get => (string)GetValue(HtmlProperty);
        set => SetValue(HtmlProperty, value);
    }

    public RichHtmlEditor()
    {
        InitializeComponent();

        BuildColorPalettes();

        // 退路文本框直接绑定到自己的 Html 属性（WebView2 不可见时才显示）
        FallbackBox.SetBinding(TextBox.TextProperty, new Binding(nameof(Html))
        {
            Source = this,
            Mode = BindingMode.TwoWay,
            UpdateSourceTrigger = UpdateSourceTrigger.PropertyChanged
        });

        Loaded += OnLoaded;
        Unloaded += OnUnloaded;
    }

    private static void OnHtmlChanged(DependencyObject d, DependencyPropertyChangedEventArgs e)
    {
        if (d is not RichHtmlEditor editor || editor._isApplyingFromEditor)
        {
            return;
        }

        var value = e.NewValue as string ?? string.Empty;
        if (editor._isReady && editor._core is not null)
        {
            _ = editor.PushHtmlToPageAsync(value);
        }
        else if (!editor._isFallback)
        {
            editor._pendingHtml = value;
        }
    }

    private void OnLoaded(object sender, RoutedEventArgs e)
    {
        ThemeManager.ThemeChanged += OnThemeChanged;
        if (!_isInitialized)
        {
            _isInitialized = true;
            _ = InitializeAsync();
        }
    }

    private void OnUnloaded(object sender, RoutedEventArgs e)
    {
        ThemeManager.ThemeChanged -= OnThemeChanged;
    }

    // ---------------------------------------------------------------- WebView2 初始化

    private async Task InitializeAsync()
    {
        try
        {
            var editorFolder = Path.Combine(AppContext.BaseDirectory, "Editor");
            if (!File.Exists(Path.Combine(editorFolder, "editor.html")))
            {
                UseFallback("找不到富文本编辑器资源（Editor/editor.html），已退回源码输入。");
                return;
            }

            // 用户数据目录放在 LocalAppData，避免程序装在只读目录时初始化失败
            var userDataFolder = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "SiteManager",
                "WebView2");
            Directory.CreateDirectory(userDataFolder);

            var environment = await CoreWebView2Environment.CreateAsync(null, userDataFolder);
            await Browser.EnsureCoreWebView2Async(environment);

            _core = Browser.CoreWebView2;
            _core.Settings.AreDefaultContextMenusEnabled = true;
            _core.Settings.AreDevToolsEnabled = false;
            _core.Settings.IsStatusBarEnabled = false;
            _core.Settings.IsZoomControlEnabled = false;
            _core.Settings.AreBrowserAcceleratorKeysEnabled = true;

            _core.SetVirtualHostNameToFolderMapping(
                VirtualHostName,
                editorFolder,
                CoreWebView2HostResourceAccessKind.Allow);

            _core.WebMessageReceived += OnWebMessageReceived;
            _core.NavigationCompleted += OnNavigationCompleted;
            _core.Navigate(EditorUrl);
        }
        catch (Exception ex)
        {
            UseFallback($"富文本编辑器加载失败（{ex.Message}），已退回源码输入。");
        }
    }

    private void OnNavigationCompleted(object? sender, CoreWebView2NavigationCompletedEventArgs e)
    {
        if (!e.IsSuccess && !_isFallback)
        {
            UseFallback("富文本编辑器页面加载失败，已退回源码输入。");
        }
    }

    private void UseFallback(string message)
    {
        _isFallback = true;
        _isReady = false;
        RibbonBand.IsEnabled = false;
        Browser.Visibility = Visibility.Collapsed;
        FallbackBox.Visibility = Visibility.Visible;
        ShowStatus(message);
    }

    // ---------------------------------------------------------------- 页面消息

    private void OnWebMessageReceived(object? sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        try
        {
            using var document = JsonDocument.Parse(e.WebMessageAsJson);
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object
                || !root.TryGetProperty("type", out var typeElement)
                || typeElement.ValueKind != JsonValueKind.String)
            {
                return;
            }

            switch (typeElement.GetString())
            {
                case "ready":
                    _isReady = true;
                    _ = HandlePageReadyAsync();
                    break;

                case "change":
                    if (root.TryGetProperty("html", out var htmlElement)
                        && htmlElement.ValueKind == JsonValueKind.String)
                    {
                        _isApplyingFromEditor = true;
                        try
                        {
                            Html = htmlElement.GetString() ?? string.Empty;
                        }
                        finally
                        {
                            _isApplyingFromEditor = false;
                        }
                    }

                    break;

                case "state":
                    if (root.TryGetProperty("state", out var stateElement))
                    {
                        ApplyState(stateElement);
                    }

                    break;

                case "stats":
                    if (root.TryGetProperty("stats", out var statsElement))
                    {
                        ApplyStats(statsElement);
                    }

                    break;

                case "sourceMode":
                    if (root.TryGetProperty("enabled", out var enabledElement))
                    {
                        _isSyncingToolbar = true;
                        try
                        {
                            SourceToggle.IsChecked = enabledElement.ValueKind == JsonValueKind.True;
                        }
                        finally
                        {
                            _isSyncingToolbar = false;
                        }
                    }

                    break;

                case "shortcut":
                    var action = GetString(root, "action");
                    if (action == "save")
                    {
                        SaveRequested?.Invoke(this, EventArgs.Empty);
                    }
                    else if (action == "savePush")
                    {
                        SaveAndPushRequested?.Invoke(this, EventArgs.Empty);
                    }

                    break;
            }
        }
        catch (Exception ex)
        {
            ShowStatus($"处理编辑器消息失败：{ex.Message}");
        }
    }

    private async Task HandlePageReadyAsync()
    {
        await SendThemeAsync();

        var html = _pendingHtml ?? Html ?? string.Empty;
        _pendingHtml = null;
        await PushHtmlToPageAsync(html);
        await CallScriptAsync("window.editorApi && window.editorApi.emitState();");
    }

    private async Task PushHtmlToPageAsync(string html)
    {
        if (_core is null || !_isReady)
        {
            _pendingHtml = html;
            return;
        }

        var htmlJson = JsonSerializer.Serialize(html ?? string.Empty);
        await CallScriptAsync($"window.editorApi && window.editorApi.setHtml({htmlJson});");
    }

    private async Task SendThemeAsync()
    {
        if (_core is null || !_isReady)
        {
            return;
        }

        var theme = ThemeManager.IsDark ? "dark" : "light";
        await CallScriptAsync($"window.editorApi && window.editorApi.setTheme('{theme}');");
    }

    private void OnThemeChanged()
    {
        if (!Dispatcher.CheckAccess())
        {
            Dispatcher.BeginInvoke(new Action(OnThemeChanged));
            return;
        }

        _ = SendThemeAsync();
    }

    // ---------------------------------------------------------------- 执行页面命令

    private async Task ExecAsync(string command, object? argument = null)
    {
        if (_isFallback || _core is null || !_isReady)
        {
            return;
        }

        var commandJson = JsonSerializer.Serialize(command);
        var argumentJson = argument is null ? "null" : JsonSerializer.Serialize(argument);
        await CallScriptAsync($"window.editorApi && window.editorApi.cmd({commandJson}, {argumentJson});");
    }

    private async Task CallScriptAsync(string script)
    {
        if (_core is null)
        {
            return;
        }

        try
        {
            await _core.ExecuteScriptAsync(script);
        }
        catch (Exception ex)
        {
            ShowStatus($"编辑器操作失败：{ex.Message}");
        }
    }

    private void ShowStatus(string message)
    {
        StatusText.Text = message;
    }

    // ---------------------------------------------------------------- 工具栏事件

    private void CommandButton_OnClick(object sender, RoutedEventArgs e)
    {
        if (sender is Button { Tag: string command } && !string.IsNullOrEmpty(command))
        {
            _ = ExecAsync(command);
        }
    }

    private void FormatToggle_OnClick(object sender, RoutedEventArgs e)
    {
        if (sender is ToggleButton { Tag: string command } && !string.IsNullOrEmpty(command))
        {
            _ = ExecAsync(command);
        }
    }

    private void QuoteButton_OnClick(object sender, RoutedEventArgs e)
    {
        _ = ExecAsync("formatBlock", "blockquote");
    }

    private void TextColorButton_OnClick(object sender, RoutedEventArgs e)
    {
        HighlightColorPopup.IsOpen = false;
        TextColorPopup.IsOpen = !TextColorPopup.IsOpen;
    }

    private void HighlightColorButton_OnClick(object sender, RoutedEventArgs e)
    {
        TextColorPopup.IsOpen = false;
        HighlightColorPopup.IsOpen = !HighlightColorPopup.IsOpen;
    }

    private void FontFamilyCombo_OnSelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        if (_isSyncingToolbar)
        {
            return;
        }

        if (FontFamilyCombo.SelectedItem is ComboBoxItem { Tag: string family })
        {
            _ = ExecAsync("fontFamily", family);
        }
    }

    private void FontSizeCombo_OnSelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        if (_isSyncingToolbar)
        {
            return;
        }

        if (FontSizeCombo.SelectedItem is ComboBoxItem { Tag: string sizeText }
            && int.TryParse(sizeText, NumberStyles.Integer, CultureInfo.InvariantCulture, out var size))
        {
            _ = ExecAsync("fontSize", size);
        }
    }

    private void BlockStyleCombo_OnSelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        if (_isSyncingToolbar)
        {
            return;
        }

        if (BlockStyleCombo.SelectedItem is ComboBoxItem { Tag: string block } && !string.IsNullOrEmpty(block))
        {
            _ = ExecAsync("formatBlock", block);
        }
    }

    private void SourceToggle_OnClick(object sender, RoutedEventArgs e)
    {
        if (_isSyncingToolbar || _isFallback || _core is null || !_isReady)
        {
            return;
        }

        var enabled = SourceToggle.IsChecked == true ? "true" : "false";
        _ = CallScriptAsync($"window.editorApi && window.editorApi.setSourceMode({enabled});");
    }

    // ---------------------------------------------------------------- 工具栏状态同步

    private void ApplyState(JsonElement state)
    {
        _isSyncingToolbar = true;
        try
        {
            BoldToggle.IsChecked = GetBool(state, "bold");
            ItalicToggle.IsChecked = GetBool(state, "italic");
            UnderlineToggle.IsChecked = GetBool(state, "underline");
            StrikeToggle.IsChecked = GetBool(state, "strikeThrough");

            var justify = GetString(state, "justify");
            AlignLeftToggle.IsChecked = justify == "left";
            AlignCenterToggle.IsChecked = justify == "center";
            AlignRightToggle.IsChecked = justify == "right";
            AlignJustifyToggle.IsChecked = justify == "justify";

            var list = GetString(state, "list");
            BulletToggle.IsChecked = list == "ul";
            NumberedToggle.IsChecked = list == "ol";

            SelectComboByTag(BlockStyleCombo, GetString(state, "block"), fallbackToFirst: true);
            SelectComboByTag(FontFamilyCombo, GetString(state, "fontFamily"), fallbackToFirst: true);
            var fontSize = GetString(state, "fontSize");
            SelectComboByTag(FontSizeCombo, fontSize, fallbackToFirst: false);

            var foreColor = GetString(state, "foreColor");
            TextColorBar.Background = string.IsNullOrEmpty(foreColor)
                ? BrushFromHex("#1f2328")
                : BrushFromHex(foreColor);

            var hiliteColor = GetString(state, "hiliteColor");
            HighlightColorBar.Background = string.IsNullOrEmpty(hiliteColor)
                ? Brushes.Transparent
                : BrushFromHex(hiliteColor);
        }
        finally
        {
            _isSyncingToolbar = false;
        }
    }

    private static void SelectComboByTag(ComboBox combo, string tag, bool fallbackToFirst)
    {
        ComboBoxItem? first = null;
        ComboBoxItem? match = null;
        foreach (var item in combo.Items)
        {
            if (item is not ComboBoxItem comboItem)
            {
                continue;
            }

            first ??= comboItem;
            if (string.Equals(comboItem.Tag as string ?? string.Empty, tag, StringComparison.OrdinalIgnoreCase))
            {
                match = comboItem;
                break;
            }
        }

        var target = match ?? (fallbackToFirst ? first : null);
        if (ReferenceEquals(combo.SelectedItem, target))
        {
            return;
        }

        if (target is null)
        {
            combo.SelectedIndex = -1;
        }
        else
        {
            combo.SelectedItem = target;
        }
    }

    private void ApplyStats(JsonElement stats)
    {
        var words = GetInt(stats, "words") ?? 0;
        var chars = GetInt(stats, "chars") ?? 0;
        StatsText.Text = $"字数 {words} · 字符 {chars}";
    }

    private static bool GetBool(JsonElement element, string name)
    {
        return element.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.True;
    }

    private static string GetString(JsonElement element, string name)
    {
        if (!element.TryGetProperty(name, out var value))
        {
            return string.Empty;
        }

        return value.ValueKind switch
        {
            JsonValueKind.String => value.GetString() ?? string.Empty,
            JsonValueKind.Number => value.GetRawText(),
            _ => string.Empty
        };
    }

    private static int? GetInt(JsonElement element, string name)
    {
        if (!element.TryGetProperty(name, out var value))
        {
            return null;
        }

        if (value.ValueKind == JsonValueKind.Number && value.TryGetInt32(out var number))
        {
            return number;
        }

        if (value.ValueKind == JsonValueKind.String
            && int.TryParse(value.GetString(), NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsed))
        {
            return parsed;
        }

        return null;
    }

    // ---------------------------------------------------------------- 调色板

    private void BuildColorPalettes()
    {
        var swatchStyle = (Style)FindResource("ColorSwatch");

        AddSwatches(TextColorPalette, swatchStyle, TextColors, TextColorPopup, "foreColor", "自动 / 深色文字");
        AddSwatches(HighlightPalette, swatchStyle, HighlightColors, HighlightColorPopup, "hiliteColor", "无高亮");
    }

    private void AddSwatches(
        WrapPanel panel,
        Style swatchStyle,
        IEnumerable<string> colors,
        Popup popup,
        string command,
        string firstTooltip)
    {
        var isFirst = true;
        foreach (var color in colors)
        {
            var hex = color;
            var tooltip = isFirst
                ? firstTooltip
                : (hex == "transparent" ? "无高亮" : hex.ToUpperInvariant());
            isFirst = false;

            var swatch = new Border
            {
                Width = 18,
                Height = 18,
                CornerRadius = new CornerRadius(3),
                BorderThickness = new Thickness(1),
                BorderBrush = new SolidColorBrush(Color.FromArgb(0x50, 0x80, 0x88, 0x92)),
                Background = hex == "transparent" ? Brushes.White : BrushFromHex(hex)
            };

            object content = swatch;
            if (hex == "transparent")
            {
                content = new TextBlock
                {
                    Text = "无",
                    FontSize = 10.5,
                    Foreground = new SolidColorBrush(Color.FromRgb(0x57, 0x60, 0x6a)),
                    HorizontalAlignment = HorizontalAlignment.Center,
                    VerticalAlignment = VerticalAlignment.Center
                };
            }

            var button = new Button
            {
                Style = swatchStyle,
                ToolTip = tooltip,
                Content = content
            };
            button.Click += (_, _) =>
            {
                popup.IsOpen = false;
                _ = ExecAsync(command, hex == "transparent" ? string.Empty : hex);
            };
            panel.Children.Add(button);
        }
    }

    private static Brush BrushFromHex(string? hex)
    {
        if (string.IsNullOrWhiteSpace(hex))
        {
            return Brushes.Transparent;
        }

        try
        {
            var color = (Color)ColorConverter.ConvertFromString(hex);
            return new SolidColorBrush(color);
        }
        catch (FormatException)
        {
            return Brushes.Transparent;
        }
    }
}