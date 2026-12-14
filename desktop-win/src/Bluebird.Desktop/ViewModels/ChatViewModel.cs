using System.Collections.ObjectModel;
using Bluebird.Desktop.Models;
using Bluebird.Desktop.Services;
using CommunityToolkit.Mvvm.ComponentModel;
using CommunityToolkit.Mvvm.Input;

namespace Bluebird.Desktop.ViewModels;

public sealed partial class ChatViewModel : ObservableObject
{
    private readonly AppServices _services;
    private CancellationTokenSource? _sendCts;
    private string? _nextCursor;

    [ObservableProperty]
    private string _inputText = string.Empty;

    [ObservableProperty]
    private bool _isSending;

    [ObservableProperty]
    private string _statusText = string.Empty;

    [ObservableProperty]
    private SessionItem? _selectedSession;

    public ChatViewModel(AppServices services) => _services = services;

    public ObservableCollection<SessionItem> Sessions { get; } = new();

    public ObservableCollection<MessageItem> Messages { get; } = new();

    public bool IsNotSending => !IsSending;

    public bool CanLoadOlder => !string.IsNullOrEmpty(_nextCursor);

    public async Task InitializeAsync()
    {
        await LoadSessionsAsync();
        if (SelectedSession is null && Sessions.Count > 0)
        {
            SelectedSession = Sessions[0];
        }
    }

    partial void OnIsSendingChanged(bool value) => OnPropertyChanged(nameof(IsNotSending));

    private long _historyGeneration;

    partial void OnSelectedSessionChanged(SessionItem? value)
    {
        _historyGeneration++;
        if (value is null)
        {
            return;
        }

        _ = LoadHistoryAsync(value.Id);
    }

    [RelayCommand]
    private async Task LoadSessionsAsync()
    {
        var previousId = SelectedSession?.Id;

        try
        {
            var payload = await _services.Api.GetAsync<SessionsResponse>("/sessions");
            Sessions.Clear();
            foreach (var row in payload.Sessions ?? new List<SessionDto>())
            {
                if (string.IsNullOrEmpty(row.Id))
                {
                    continue;
                }

                Sessions.Add(new SessionItem
                {
                    Id = row.Id,
                    Title = row.Title ?? string.Empty,
                    UpdatedAt = row.UpdatedAt ?? string.Empty,
                });
            }

            StatusText = string.Empty;

            if (Sessions.Count > 0)
            {
                SelectedSession = Sessions.FirstOrDefault(item => item.Id == previousId) ?? Sessions[0];
            }
        }
        catch (Exception ex)
        {
            StatusText = $"会话加载失败：{ex.Message}";
        }
    }

    [RelayCommand]
    private async Task NewSessionAsync()
    {
        try
        {
            var created = await _services.Api.PostAsync<NewSessionResponse>("/sessions", new { title = "新对话" });
            var id = created.Session?.Id;
            if (string.IsNullOrEmpty(id))
            {
                StatusText = "新建会话失败：服务端没返回会话 id";
                return;
            }

            await LoadSessionsAsync();
            SelectedSession = Sessions.FirstOrDefault(item => item.Id == id) ?? SelectedSession;
        }
        catch (Exception ex)
        {
            StatusText = $"新建会话失败：{ex.Message}";
        }
    }

    [RelayCommand]
    private async Task DeleteSessionAsync()
    {
        if (SelectedSession is null)
        {
            return;
        }

        try
        {
            await _services.Api.DeleteAsync($"/sessions/{Uri.EscapeDataString(SelectedSession.Id)}");
            SelectedSession = null;
            Messages.Clear();
            await LoadSessionsAsync();
        }
        catch (Exception ex)
        {
            StatusText = $"删除会话失败：{ex.Message}";
        }
    }

    private async Task LoadHistoryAsync(string sessionId)
    {
        var generation = _historyGeneration;
        Messages.Clear();
        _nextCursor = null;
        OnPropertyChanged(nameof(CanLoadOlder));

        try
        {
            var page = await _services.Api.GetAsync<HistoryResponse>(
                $"/history?sessionId={Uri.EscapeDataString(sessionId)}&limit=200");
            if (generation != _historyGeneration) return;
            AppendHistory(page);
            StatusText = string.Empty;
        }
        catch (Exception ex)
        {
            if (generation != _historyGeneration) return;
            StatusText = $"历史加载失败：{ex.Message}";
        }
    }

    [RelayCommand]
    private async Task LoadOlderAsync()
    {
        if (SelectedSession is null || string.IsNullOrEmpty(_nextCursor))
        {
            return;
        }

        var generation = _historyGeneration;
        try
        {
            var page = await _services.Api.GetAsync<HistoryResponse>(
                $"/history?sessionId={Uri.EscapeDataString(SelectedSession.Id)}&limit=200&before={Uri.EscapeDataString(_nextCursor)}");
            if (generation != _historyGeneration) return;
            PrependHistory(page);
        }
        catch (Exception ex)
        {
            if (generation != _historyGeneration) return;
            StatusText = $"更早历史加载失败：{ex.Message}";
        }
    }

    [RelayCommand]
    private async Task SendAsync()
    {
        var text = InputText.Trim();
        if (text.Length == 0 || IsSending)
        {
            return;
        }

        var sessionId = SelectedSession?.Id ?? "default";
        InputText = string.Empty;
        IsSending = true;
        StatusText = string.Empty;

        Messages.Add(MessageItem.CreateUser(text));
        var assistant = MessageItem.CreateAssistant();
        Messages.Add(assistant);

        _sendCts = new CancellationTokenSource();
        // 幂等键：重试时复用同一个值，服务端据此返回首次响应而不是再生成一次。
        var payload = new
        {
            message = text,
            sessionId,
            clientMessageId = Guid.NewGuid().ToString("N"),
        };

        try
        {
            var outcome = await _services.ChatStream.StreamAsync(
                payload,
                streamEvent => OnStreamEvent(assistant, streamEvent),
                _sendCts.Token);

            switch (outcome.Kind)
            {
                case ChatStreamOutcomeKind.Done:
                    assistant.ApplyAuthoritative(outcome.Done);
                    break;

                case ChatStreamOutcomeKind.Fallback:
                    // 一个 delta 都没收到：回退非流式 /chat，不会产生两条不同回复。
                    var response = await _services.Api.PostAsync<ChatResponse>("/chat", payload);
                    assistant.ApplyAuthoritative(response);
                    break;

                case ChatStreamOutcomeKind.Aborted:
                    StatusText = "已停止生成";
                    break;

                case ChatStreamOutcomeKind.Error:
                default:
                    assistant.SetError(outcome.Message ?? "发送失败");
                    break;
            }
        }
        catch (Exception ex)
        {
            assistant.SetError(ex.Message);
        }
        finally
        {
            IsSending = false;
            _sendCts?.Dispose();
            _sendCts = null;
        }
    }

    [RelayCommand]
    private void Stop() => _sendCts?.Cancel();

    private static void OnStreamEvent(MessageItem assistant, ChatStreamEvent streamEvent)
    {
        switch (streamEvent.Type)
        {
            case "delta" when !string.IsNullOrEmpty(streamEvent.Content):
                assistant.AppendDelta(streamEvent.Content);
                break;

            case "tool_start":
                assistant.AddTool(streamEvent.Name ?? "tool");
                break;

            case "tool_end":
                assistant.FinishTool(streamEvent.Name ?? "tool", streamEvent.Ok ?? false);
                break;

            // meta / 未知 type：骨架期不处理。
        }
    }

    private void AppendHistory(HistoryResponse page)
    {
        foreach (var row in page.History ?? new List<HistoryRow>())
        {
            if (!IsRenderable(row))
            {
                continue;
            }

            Messages.Add(MessageItem.FromHistory(row));
        }

        // 空页一律收敛 hasMore，避免界面反复触发加载。
        _nextCursor = page.HasMore && Messages.Count > 0 ? page.NextCursor : null;
        OnPropertyChanged(nameof(CanLoadOlder));
    }

    private void PrependHistory(HistoryResponse page)
    {
        var older = (page.History ?? new List<HistoryRow>())
            .Where(IsRenderable)
            .Select(MessageItem.FromHistory)
            .ToList();

        // 服务端按时间升序返回：倒着插到最前面，保持原有顺序。
        for (var i = older.Count - 1; i >= 0; i--)
        {
            Messages.Insert(0, older[i]);
        }

        _nextCursor = page.HasMore && older.Count > 0 ? page.NextCursor : null;
        OnPropertyChanged(nameof(CanLoadOlder));
    }

    /// <summary>子 Agent 结果消息（bot-result- 前缀）由任务页展示，聊天页过滤掉。</summary>
    private static bool IsRenderable(HistoryRow row) =>
        !string.IsNullOrEmpty(row.Id)
        && !string.IsNullOrEmpty(row.Content)
        && !row.Id.StartsWith("bot-result-", StringComparison.Ordinal);
}
