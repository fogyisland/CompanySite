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

        var resources = (container as FrameworkElement)?.Resources;
        if (resources is null)
        {
            return null;
        }

        var key = row.Kind switch
        {
            FieldKind.CheckBox => "CheckTemplate",
            FieldKind.Multiline or FieldKind.Html => "MultilineTemplate",
            FieldKind.Number => "NumberTemplate",
            FieldKind.Select => "SelectTemplate",
            _ => "TextTemplate"
        };

        return resources[key] as DataTemplate;
    }
}
