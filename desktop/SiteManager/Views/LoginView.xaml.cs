using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using SiteManager.Services;
using SiteManager.ViewModels;

namespace SiteManager.Views;

/// <summary>登录窗口。</summary>
public partial class LoginView : Window
{
    private LoginViewModel? _boundViewModel;

    /// <summary>正在把「显示密码」的两个输入框互相拷贝，避免事件回环。</summary>
    private bool _isSyncingPassword;

    public LoginView()
    {
        InitializeComponent();

        ThemeButton.Content = ThemeManager.ToggleLabel;
        WindowThemeHelper.Attach(this);

        // DataContext 是在窗口构造之后才赋值的（new LoginView { DataContext = ... }），
        // 构造时判断 DataContext 只会拿到 null —— LoggedIn 事件会永远挂不上，
        // 结果就是「登录成功但窗口不关，再点一次登录变成空密码被拒」。
        DataContextChanged += OnDataContextChanged;
    }

    private void OnDataContextChanged(object sender, DependencyPropertyChangedEventArgs e)
    {
        if (_boundViewModel is not null)
        {
            _boundViewModel.LoggedIn -= OnLoggedIn;
        }

        _boundViewModel = DataContext as LoginViewModel;
        if (_boundViewModel is not null)
        {
            _boundViewModel.LoggedIn += OnLoggedIn;
        }
    }

    private void OnLoggedIn(object? sender, EventArgs e)
    {
        // 同步清掉两个密码控件本身：视图模型已把 Password 置空，
        // 但密码框里残留的圆点不会自己消失。
        _isSyncingPassword = true;
        PasswordBox.Password = string.Empty;
        PasswordTextBox.Text = string.Empty;
        _isSyncingPassword = false;
        DialogResult = true;
    }

    private void PasswordBox_OnPasswordChanged(object sender, RoutedEventArgs e)
    {
        if (_isSyncingPassword)
        {
            return;
        }

        if (DataContext is LoginViewModel viewModel)
        {
            viewModel.Password = PasswordBox.Password;
        }
    }

    private void PasswordTextBox_OnTextChanged(object sender, TextChangedEventArgs e)
    {
        if (_isSyncingPassword)
        {
            return;
        }

        if (DataContext is LoginViewModel viewModel)
        {
            viewModel.Password = PasswordTextBox.Text;
        }
    }

    /// <summary>切换「显示密码」：明文框与密文框互相同步内容。</summary>
    private void ShowPassword_OnChanged(object sender, RoutedEventArgs e)
    {
        var showPlain = ShowPasswordCheck.IsChecked == true;

        _isSyncingPassword = true;
        if (showPlain)
        {
            PasswordTextBox.Text = PasswordBox.Password;
        }
        else
        {
            PasswordBox.Password = PasswordTextBox.Text;
        }

        _isSyncingPassword = false;

        PasswordTextBox.Visibility = showPlain ? Visibility.Visible : Visibility.Collapsed;
        PasswordBox.Visibility = showPlain ? Visibility.Collapsed : Visibility.Visible;

        if (showPlain)
        {
            PasswordTextBox.Focus();
            PasswordTextBox.CaretIndex = PasswordTextBox.Text.Length;
        }
        else
        {
            PasswordBox.Focus();
        }
    }

    private void PasswordBox_OnPreviewKeyDown(object sender, KeyEventArgs e)
    {
        UpdateCapsLockHint();
    }

    private void PasswordTextBox_OnPreviewKeyDown(object sender, KeyEventArgs e)
    {
        UpdateCapsLockHint();
    }

    private void UpdateCapsLockHint()
    {
        CapsLockHint.Visibility = Keyboard.IsKeyToggled(Key.CapsLock)
            ? Visibility.Visible
            : Visibility.Collapsed;
    }

    private void ThemeButton_OnClick(object sender, RoutedEventArgs e)
    {
        ThemeManager.Toggle();
        App.Store.SetSetting("theme", ThemeManager.Current);
        ThemeButton.Content = ThemeManager.ToggleLabel;
    }

    private async void LoginButton_OnClick(object sender, RoutedEventArgs e)
    {
        UpdateCapsLockHint();

        if (DataContext is LoginViewModel viewModel)
        {
            await viewModel.LoginCommand.ExecuteAsync(null);
        }
    }
}