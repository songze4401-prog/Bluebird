using Bluebird.Desktop.Models;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;

namespace Bluebird.Desktop.Controls;

/// <summary>按段落类型选模板：代码段走深色等宽样式，其余走普通文本。</summary>
public sealed partial class MessageSegmentTemplateSelector : DataTemplateSelector
{
    public DataTemplate? TextTemplate { get; set; }

    public DataTemplate? CodeTemplate { get; set; }

    protected override DataTemplate? SelectTemplateCore(object item) =>
        item is MessageSegment { IsCode: true } ? CodeTemplate : TextTemplate;

    protected override DataTemplate? SelectTemplateCore(object item, DependencyObject container) =>
        SelectTemplateCore(item);
}
