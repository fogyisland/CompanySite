using System.Windows;
using System.Windows.Controls;
using SiteManager.ViewModels;

namespace SiteManager.Views;

/// <summary>登录窗口。</summary>
public partial class LoginView : Window
{
    private LoginViewModel? _boundViewModel;

    public LoginView()
    {
        InitializeComponent();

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
        // 同步清掉密码框控件本身：视图模型已把 Password 置空，
        // 但 PasswordBox 里残留的圆点不会自己消失。
        PasswordBox.Password = string.Empty;
        DialogResult = true;
    }

    private void PasswordBox_OnPasswordChanged(object sender, RoutedEventArgs e)
    {
        if (DataContext is LoginViewModel viewModel)
        {
            viewModel.Password = PasswordBox.Password;
        }
    }

    private async void LoginButton_OnClick(object sender, RoutedEventArgs e)
    {
        if (DataContext is LoginViewModel viewModel)
        {
            await viewModel.LoginCommand.ExecuteAsync(null);
        }
    }
}
