using System.Collections.ObjectModel;
using Bluebird.Desktop.Models;
using Bluebird.Desktop.Services;
using CommunityToolkit.Mvvm.ComponentModel;
using CommunityToolkit.Mvvm.Input;

namespace Bluebird.Desktop.ViewModels;

public sealed partial class TasksViewModel : ObservableObject
{
    private static readonly HashSet<string> ActiveStatuses = new(StringComparer.Ordinal)
    {
        "queued",
        "accepted",
        "running",
        "waiting_approval",
        "retrying",
    };

    private static readonly Dictionary<string, string> StatusLabels = new(StringComparer.Ordinal)
    {
        ["queued"] = "排队中",
        ["accepted"] = "已接单",
        ["running"] = "执行中",
        ["waiting_approval"] = "等你审批",
        ["retrying"] = "重试中",
        ["recovery"] = "待恢复",
        ["completed"] = "结果已回传",
        ["failed"] = "失败",
        ["cancelled"] = "已取消",
        ["timed_out"] = "超时",
    };

    private static readonly Dictionary<string, string> ApprovalLabels = new(StringComparer.Ordinal)
    {
        ["workspace.write"] = "工作区写入",
        ["review.escalate"] = "审校升级",
        ["agent.improvement"] = "改进发布",
    };

    private readonly AppServices _services;

    [ObservableProperty]
    private string _statusText = string.Empty;

    public TasksViewModel(AppServices services) => _services = services;

    public ObservableCollection<TaskItem> ActiveTasks { get; } = new();

    public ObservableCollection<TaskItem> DoneTasks { get; } = new();

    public ObservableCollection<ApprovalItem> Approvals { get; } = new();

    public Task InitializeAsync() => RefreshAsync();

    [RelayCommand]
    private async Task RefreshAsync()
    {
        try
        {
            var names = await LoadAgentNamesAsync();
            var tasks = await _services.Api.GetAsync<TasksResponse>("/agent-tasks?limit=20");

            ActiveTasks.Clear();
            DoneTasks.Clear();
            foreach (var row in tasks.Tasks ?? new List<TaskDto>())
            {
                var item = ToTaskItem(row, names);
                if (ActiveStatuses.Contains(row.Status ?? string.Empty))
                {
                    ActiveTasks.Add(item);
                }
                else
                {
                    DoneTasks.Add(item);
                }
            }

            Approvals.Clear();
            foreach (var botId in names.Keys)
            {
                foreach (var approval in await LoadPendingApprovalsAsync(botId))
                {
                    Approvals.Add(approval);
                }
            }

            StatusText = string.Empty;
        }
        catch (Exception ex)
        {
            StatusText = $"任务加载失败：{ex.Message}";
        }
    }

    [RelayCommand]
    private async Task CancelTaskAsync(TaskItem? task)
    {
        if (task is null || string.IsNullOrEmpty(task.Id))
        {
            return;
        }

        try
        {
            await _services.Api.PostAsync<object>($"/agent-tasks/{Uri.EscapeDataString(task.Id)}/cancel");
            await RefreshAsync();
        }
        catch (Exception ex)
        {
            StatusText = $"取消任务失败：{ex.Message}";
        }
    }

    [RelayCommand]
    private Task ApproveAsync(ApprovalItem? item) => DecideAsync(item, "approve", "在桌面端同意");

    [RelayCommand]
    private Task RejectAsync(ApprovalItem? item) => DecideAsync(item, "reject", "在桌面端拒绝");

    [RelayCommand]
    private async Task ExecuteAsync(ApprovalItem? item)
    {
        if (item is null || string.IsNullOrEmpty(item.Id))
        {
            return;
        }

        try
        {
            // execute 不需要 body：服务端按已批准状态直接执行。
            await _services.Api.PostAsync<object>($"/agent-approvals/{Uri.EscapeDataString(item.Id)}/execute");
            await RefreshAsync();
        }
        catch (Exception ex)
        {
            StatusText = $"执行审批失败：{ex.Message}";
        }
    }

    private async Task DecideAsync(ApprovalItem? item, string action, string reason)
    {
        if (item is null || string.IsNullOrEmpty(item.Id))
        {
            return;
        }

        try
        {
            await _services.Api.PostAsync<object>(
                $"/agent-approvals/{Uri.EscapeDataString(item.Id)}/{action}",
                new { reason });
            await RefreshAsync();
        }
        catch (Exception ex)
        {
            StatusText = $"审批操作失败：{ex.Message}";
        }
    }

    private async Task<Dictionary<string, string>> LoadAgentNamesAsync()
    {
        var map = new Dictionary<string, string>(StringComparer.Ordinal);
        try
        {
            var payload = await _services.Api.GetAsync<AgentsResponse>("/agents");
            foreach (var row in payload.Agents ?? new List<AgentDto>())
            {
                if (string.IsNullOrEmpty(row.BotId))
                {
                    continue;
                }

                map[row.BotId] = string.IsNullOrEmpty(row.DisplayName) ? row.BotId : row.DisplayName;
            }
        }
        catch
        {
            // 名称表拉取失败时回退 botId，不影响列表渲染。
        }

        return map;
    }

    private async Task<List<ApprovalItem>> LoadPendingApprovalsAsync(string botId)
    {
        var list = new List<ApprovalItem>();
        try
        {
            var payload = await _services.Api.GetAsync<ApprovalsResponse>(
                $"/agents/{Uri.EscapeDataString(botId)}/approvals?limit=20");

            foreach (var row in payload.Approvals ?? new List<ApprovalDto>())
            {
                if (row.Status != "pending" || string.IsNullOrEmpty(row.ApprovalId))
                {
                    continue;
                }

                var label = ApprovalLabels.TryGetValue(row.Operation ?? string.Empty, out var known)
                    ? known
                    : row.Operation ?? "待审批操作";
                var path = row.Payload?.Path;
                list.Add(new ApprovalItem
                {
                    Id = row.ApprovalId,
                    Title = string.IsNullOrEmpty(path) ? label : $"{label}：{path}",
                    Meta = $"{botId} · {TimeFormat.ToDate(row.RequestedAt)}".Trim(' ', '·'),
                });
            }
        }
        catch
        {
            // 单个 Agent 的审批拉取失败不拖垮整个列表。
        }

        return list;
    }

    private static TaskItem ToTaskItem(TaskDto row, Dictionary<string, string> names)
    {
        var botId = row.BotId ?? string.Empty;
        var agent = names.TryGetValue(botId, out var name) ? name : (botId.Length > 0 ? botId : "Agent");
        var goal = (row.Goal ?? string.Empty).Split('\n')[0].Trim();
        var title = goal.Length > 42 ? $"{goal[..42]}…" : goal;
        var status = row.Status ?? string.Empty;

        return new TaskItem
        {
            Id = row.TaskId ?? string.Empty,
            Title = title.Length > 0 ? title : (row.TaskType ?? "任务"),
            Agent = agent,
            RawStatus = status,
            Status = StatusLabels.TryGetValue(status, out var label) ? label : status,
        };
    }
}
