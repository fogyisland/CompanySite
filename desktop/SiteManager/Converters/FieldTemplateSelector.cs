using System.Windows;
using System.Windows.Controls;
using SiteManager.Models;
using SiteManager.ViewModels;

namespace SiteManager.Converters;

/// <summary>按字段类型挑选编辑控件的模板。</summary>
public sealed class FieldTemplateSelector : DataTemplateSelector
{
    public override DataTemplate? SelectTemplate(object? item, DependencyObject container)
    {
        if (item is not FieldRowViewModel row)
        {
            return null;
        }

        var key = row.Kind switch
        {
            FieldKind.CheckBox => "CheckTemplate",
            FieldKind.Html => "HtmlTemplate",
            FieldKind.Multiline => "MultilineTemplate",
            FieldKind.StringList => "StringListTemplate",
            FieldKind.Number => "NumberTemplate",
            FieldKind.Select => "SelectTemplate",
            _ => "TextTemplate"
        };

        // 模板定义在窗口的 Resources 里，而容器（ContentPresenter）自己的 Resources
        // 是空的 —— 用 container.Resources 永远取不到模板，编辑器就只剩标签、没有输入框。
        // TryFindResource 会沿元素树一路查到窗口与 App 资源。
        return (container as FrameworkElement)?.TryFindResource(key) as DataTemplate;
    }
}