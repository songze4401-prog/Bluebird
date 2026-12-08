using System.Text.Json;
using System.Text.Json.Serialization;

namespace Bluebird.Desktop.Models;

// ---- 会话 ----

public sealed class SessionsResponse
{
    [JsonPropertyName("sessions")]
    public List<SessionDto>? Sessions { get; set; }
}

public sealed class SessionDto
{
    [JsonPropertyName("id")]
    public string? Id { get; set; }

    [JsonPropertyName("title")]
    public string? Title { get; set; }

    [JsonPropertyName("updatedAt")]
    public string? UpdatedAt { get; set; }
}

public sealed class NewSessionResponse
{
    [JsonPropertyName("session")]
    public SessionDto? Session { get; set; }
}

// ---- 历史 ----

/// <summary>服务端分页契约：{ history, hasMore, nextCursor }，游标是本页最早一条的 id。</summary>
public sealed class HistoryResponse
{
    [JsonPropertyName("history")]
    public List<HistoryRow>? History { get; set; }

    [JsonPropertyName("hasMore")]
    public bool HasMore { get; set; }

    [JsonPropertyName("nextCursor")]
    public string? NextCursor { get; set; }
}

public sealed class HistoryRow
{
    [JsonPropertyName("id")]
    public string? Id { get; set; }

    [JsonPropertyName("role")]
    public string? Role { get; set; }

    [JsonPropertyName("content")]
    public string? Content { get; set; }

    [JsonPropertyName("createdAt")]
    public string? CreatedAt { get; set; }

    [JsonPropertyName("toolSteps")]
    public JsonElement? ToolSteps { get; set; }
}

// ---- 聊天回复（done 事件与非流式 /chat 同源） ----

public sealed class ChatResponse
{
    [JsonPropertyName("reply")]
    public string? Reply { get; set; }

    [JsonPropertyName("replies")]
    public List<ReplySegmentDto>? Replies { get; set; }

    [JsonPropertyName("sessionId")]
    public string? SessionId { get; set; }

    [JsonPropertyName("assistantMessageId")]
    public string? AssistantMessageId { get; set; }

    [JsonPropertyName("createdAt")]
    public string? CreatedAt { get; set; }

    [JsonPropertyName("model")]
    public string? Model { get; set; }

    [JsonPropertyName("agentNotice")]
    public string? AgentNotice { get; set; }

    [JsonPropertyName("toolSteps")]
    public JsonElement? ToolSteps { get; set; }

    /// <summary>骨架期只取正文：优先 reply，缺省时把分段 replies 拼起来。</summary>
    public string ResolveText()
    {
        if (!string.IsNullOrEmpty(Reply))
        {
            return Reply;
        }

        if (Replies is { Count: > 0 })
        {
            return string.Join(
                "\n",
                Replies.Where(segment => !string.IsNullOrEmpty(segment.Content)).Select(segment => segment.Content));
        }

        return string.Empty;
    }
}

public sealed class ReplySegmentDto
{
    [JsonPropertyName("id")]
    public string? Id { get; set; }

    [JsonPropertyName("content")]
    public string? Content { get; set; }
}

// ---- Agent / 任务 / 审批 ----

public sealed class AgentsResponse
{
    [JsonPropertyName("agents")]
    public List<AgentDto>? Agents { get; set; }
}

public sealed class AgentDto
{
    [JsonPropertyName("botId")]
    public string? BotId { get; set; }

    [JsonPropertyName("displayName")]
    public string? DisplayName { get; set; }
}

public sealed class TasksResponse
{
    [JsonPropertyName("tasks")]
    public List<TaskDto>? Tasks { get; set; }
}

public sealed class TaskDto
{
    [JsonPropertyName("taskId")]
    public string? TaskId { get; set; }

    [JsonPropertyName("goal")]
    public string? Goal { get; set; }

    [JsonPropertyName("taskType")]
    public string? TaskType { get; set; }

    [JsonPropertyName("botId")]
    public string? BotId { get; set; }

    [JsonPropertyName("status")]
    public string? Status { get; set; }
}

public sealed class ApprovalsResponse
{
    [JsonPropertyName("approvals")]
    public List<ApprovalDto>? Approvals { get; set; }
}

public sealed class ApprovalDto
{
    [JsonPropertyName("approvalId")]
    public string? ApprovalId { get; set; }

    [JsonPropertyName("botId")]
    public string? BotId { get; set; }

    [JsonPropertyName("taskId")]
    public string? TaskId { get; set; }

    [JsonPropertyName("operation")]
    public string? Operation { get; set; }

    [JsonPropertyName("payload")]
    public ApprovalPayloadDto? Payload { get; set; }

    [JsonPropertyName("requestedAt")]
    public string? RequestedAt { get; set; }

    [JsonPropertyName("status")]
    public string? Status { get; set; }
}

public sealed class ApprovalPayloadDto
{
    [JsonPropertyName("path")]
    public string? Path { get; set; }

    [JsonPropertyName("verdict")]
    public string? Verdict { get; set; }
}

// ---- 工作区文件 ----

public sealed class WorkspaceFilesResponse
{
    [JsonPropertyName("path")]
    public string? Path { get; set; }

    [JsonPropertyName("entries")]
    public List<WorkspaceFileEntryDto>? Entries { get; set; }

    [JsonPropertyName("truncated")]
    public bool Truncated { get; set; }
}

public sealed class WorkspaceFileEntryDto
{
    [JsonPropertyName("name")]
    public string? Name { get; set; }

    [JsonPropertyName("path")]
    public string? Path { get; set; }

    [JsonPropertyName("type")]
    public string? Type { get; set; }

    [JsonPropertyName("size")]
    public long Size { get; set; }

    [JsonPropertyName("mtime")]
    public string? Mtime { get; set; }

    [JsonPropertyName("editable")]
    public bool Editable { get; set; }
}

public sealed class WorkspaceTextResponse
{
    [JsonPropertyName("path")]
    public string? Path { get; set; }

    [JsonPropertyName("content")]
    public string? Content { get; set; }

    [JsonPropertyName("version")]
    public string? Version { get; set; }

    [JsonPropertyName("mtime")]
    public string? Mtime { get; set; }

    [JsonPropertyName("editable")]
    public bool Editable { get; set; }
}

public sealed class WorkspaceSaveResponse
{
    [JsonPropertyName("ok")]
    public bool Ok { get; set; }

    [JsonPropertyName("path")]
    public string? Path { get; set; }

    [JsonPropertyName("version")]
    public string? Version { get; set; }
}
