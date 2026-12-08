using System.Globalization;

namespace Bluebird.Desktop.Models;

public sealed class SessionItem
{
    public string Id { get; init; } = string.Empty;

    public string Title { get; init; } = string.Empty;

    public string UpdatedAt { get; init; } = string.Empty;

    public string Display => string.IsNullOrWhiteSpace(Title) ? "新会话" : Title;

    public string DateLabel => UpdatedAt.Length >= 10 ? UpdatedAt[..10] : string.Empty;
}

public sealed class TaskItem
{
    public string Id { get; init; } = string.Empty;

    public string Title { get; init; } = string.Empty;

    public string Agent { get; init; } = string.Empty;

    public string Status { get; init; } = string.Empty;

    public string RawStatus { get; init; } = string.Empty;

    public string Subtitle => $"{Agent} · {Status}";
}

public sealed class ApprovalItem
{
    public string Id { get; init; } = string.Empty;

    public string Title { get; init; } = string.Empty;

    public string Meta { get; init; } = string.Empty;
}

public sealed class FileEntryItem
{
    public string Path { get; init; } = string.Empty;

    public string Name { get; init; } = string.Empty;

    public bool IsDirectory { get; init; }

    public bool Editable { get; init; }

    public string SizeLabel { get; init; } = string.Empty;

    public string DateLabel { get; init; } = string.Empty;

    public string KindLabel => IsDirectory ? "目录" : "文件";

    public string MetaLabel => $"{SizeLabel} {DateLabel}".Trim();
}

/// <summary>时间格式化：ISO → 本地 HH:mm；解析不了就留空，不猜。</summary>
public static class TimeFormat
{
    public static string ToClock(string? iso)
    {
        if (string.IsNullOrWhiteSpace(iso))
        {
            return string.Empty;
        }

        return DateTime.TryParse(
            iso,
            CultureInfo.InvariantCulture,
            DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal,
            out var utc)
            ? utc.ToLocalTime().ToString("HH:mm", CultureInfo.InvariantCulture)
            : string.Empty;
    }

    public static string ToDate(string? iso)
    {
        if (string.IsNullOrWhiteSpace(iso))
        {
            return string.Empty;
        }

        return DateTime.TryParse(
            iso,
            CultureInfo.InvariantCulture,
            DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal,
            out var utc)
            ? utc.ToLocalTime().ToString("yyyy-MM-dd HH:mm", CultureInfo.InvariantCulture)
            : string.Empty;
    }
}

public static class SizeFormat
{
    public static string ToLabel(long bytes)
    {
        if (bytes < 1024)
        {
            return $"{bytes} B";
        }

        if (bytes < 1024 * 1024)
        {
            return $"{bytes / 1024.0:0.#} KB";
        }

        return $"{bytes / (1024.0 * 1024.0):0.#} MB";
    }
}
