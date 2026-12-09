using System.Collections.ObjectModel;
using System.Globalization;
using System.Text;
using CommunityToolkit.Mvvm.ComponentModel;
using Microsoft.UI.Xaml.Media;
using Windows.UI;

namespace Bluebird.Desktop.Models;

/// <summary>消息正文的一段：普通文本或代码块（骨架期只做这两种）。</summary>
public sealed class MessageSegment
{
    public bool IsCode { get; init; }

    public string Text { get; init; } = string.Empty;

    public string Language { get; init; } = string.Empty;

    public bool HasLanguage => !string.IsNullOrEmpty(Language);

    /// <summary>按 ``` 围栏把正文切成文本段与代码段。</summary>
    public static IEnumerable<MessageSegment> Parse(string text)
    {
        if (string.IsNullOrEmpty(text))
        {
            yield break;
        }

        var lines = text.Replace("\r\n", "\n", StringComparison.Ordinal).Split('\n');
        var buffer = new StringBuilder();
        var inCode = false;
        var language = string.Empty;

        foreach (var line in lines)
        {
            var trimmedStart = line.TrimStart();
            if (trimmedStart.StartsWith("```", StringComparison.Ordinal))
            {
                if (inCode)
                {
                    yield return Code(buffer.ToString(), language);
                    buffer.Clear();
                    inCode = false;
                    language = string.Empty;
                }
                else
                {
                    if (buffer.Length > 0)
                    {
                        yield return Plain(buffer.ToString());
                        buffer.Clear();
                    }

                    inCode = true;
                    language = trimmedStart[3..].Trim();
                }

                continue;
            }

            buffer.Append(line).Append('\n');
        }

        if (buffer.Length > 0)
        {
            yield return inCode ? Code(buffer.ToString(), language) : Plain(buffer.ToString());
        }
    }

    private static MessageSegment Plain(string text) =>
        new() { IsCode = false, Text = text.TrimEnd('\n') };

    private static MessageSegment Code(string text, string language) =>
        new() { IsCode = true, Text = text.TrimEnd('\n'), Language = language };
}

/// <summary>
/// 一条聊天消息。流式期间 AppendDelta 逐字追加；done 之后用权威回复覆盖。
/// </summary>
public sealed partial class MessageItem : ObservableObject
{
    private static readonly SolidColorBrush UserBrush = new(Color.FromArgb(0xFF, 0xE6, 0xF0, 0xFF));
    private static readonly SolidColorBrush AssistantBrush = new(Color.FromArgb(0xFF, 0xF4, 0xF4, 0xF6));

    /// <summary>工具名 → 中文短句（与 lib/constants.ts 的 TOOL_LABEL 对齐，未登记的原样显示）。</summary>
    private static readonly Dictionary<string, string> ToolLabels = new(StringComparer.Ordinal)
    {
        ["memory_search"] = "检索记忆",
        ["memory_remember"] = "写入记忆",
        ["knowledge_search"] = "检索知识",
    };

    private readonly List<string> _tools = new();

    public string Id { get; set; } = string.Empty;

    public bool IsUser { get; init; }

    public SolidColorBrush BubbleBrush => IsUser ? UserBrush : AssistantBrush;

    [ObservableProperty]
    private string _text = string.Empty;

    [ObservableProperty]
    private string _time = string.Empty;

    [ObservableProperty]
    private string _toolSummary = string.Empty;

    public ObservableCollection<MessageSegment> Segments { get; } = new();

    public bool HasToolSummary => !string.IsNullOrEmpty(ToolSummary);

    public static MessageItem FromHistory(HistoryRow row)
    {
        var item = new MessageItem
        {
            Id = row.Id ?? string.Empty,
            IsUser = row.Role == "user",
            Time = TimeFormat.ToClock(row.CreatedAt),
        };
        item.Text = row.Content ?? string.Empty;
        item.RebuildSegments();
        return item;
    }

    public static MessageItem CreateUser(string text)
    {
        var item = new MessageItem
        {
            IsUser = true,
            Time = DateTime.Now.ToString("HH:mm", CultureInfo.InvariantCulture),
        };
        item.Text = text;
        item.RebuildSegments();
        return item;
    }

    public static MessageItem CreateAssistant() => new()
    {
        IsUser = false,
        Time = DateTime.Now.ToString("HH:mm", CultureInfo.InvariantCulture),
    };

    public void AppendDelta(string content)
    {
        Text += content;
        RebuildSegments();
    }

    /// <summary>done 事件到达：用服务端权威回复覆盖增量正文。</summary>
    public void ApplyAuthoritative(ChatResponse? response)
    {
        var authoritative = response?.ResolveText();
        if (!string.IsNullOrEmpty(authoritative))
        {
            Text = authoritative;
        }

        var createdAt = TimeFormat.ToClock(response?.CreatedAt);
        if (!string.IsNullOrEmpty(createdAt))
        {
            Time = createdAt;
        }

        RebuildSegments();
    }

    public void SetError(string message)
    {
        Text = string.IsNullOrEmpty(Text) ? message : $"{Text}\n\n（{message}）";
        RebuildSegments();
    }

    public void AddTool(string name)
    {
        _tools.Add($"{Label(name)}…");
        UpdateToolSummary();
    }

    public void FinishTool(string name, bool ok)
    {
        var label = Label(name);
        for (var i = _tools.Count - 1; i >= 0; i--)
        {
            if (_tools[i].StartsWith(label, StringComparison.Ordinal))
            {
                _tools[i] = $"{label}{(ok ? " ✓" : " ✗")}";
                UpdateToolSummary();
                return;
            }
        }

        _tools.Add($"{label}{(ok ? " ✓" : " ✗")}");
        UpdateToolSummary();
    }

    private static string Label(string name) =>
        ToolLabels.TryGetValue(name, out var label) ? label : name;

    private void UpdateToolSummary()
    {
        ToolSummary = _tools.Count == 0 ? string.Empty : $"工具：{string.Join("、", _tools)}";
        OnPropertyChanged(nameof(HasToolSummary));
    }

    private void RebuildSegments()
    {
        Segments.Clear();
        foreach (var segment in MessageSegment.Parse(Text))
        {
            Segments.Add(segment);
        }
    }
}
