using System.Text.Json;

namespace Bluebird.Desktop.Services;

/// <summary>
/// 本地设置（后端地址、Token、窗口尺寸）。
/// 免打包应用不能用 ApplicationData.Current，改为可执行文件同目录的 settings.json（便携式，随安装目录留在 D 盘）。
/// 骨架期 Token 明文存；后续换 DPAPI 加密。
/// </summary>
public sealed class SettingsStore
{
    private static readonly JsonSerializerOptions JsonOptions = new() { WriteIndented = true };

    private readonly string _filePath;
    private readonly Dictionary<string, string> _values;

    public SettingsStore()
    {
        _filePath = Path.Combine(AppContext.BaseDirectory, "settings.json");
        _values = Load(_filePath);
    }

    public string BaseUrl
    {
        get => Get("baseUrl") ?? "http://127.0.0.1:3000";
        set => Set("baseUrl", value);
    }

    public string Token
    {
        get => Get("token") ?? string.Empty;
        set => Set("token", value);
    }

    public double? WindowWidth
    {
        get => GetDouble("windowWidth");
        set => Set("windowWidth", value?.ToString("0", System.Globalization.CultureInfo.InvariantCulture));
    }

    public double? WindowHeight
    {
        get => GetDouble("windowHeight");
        set => Set("windowHeight", value?.ToString("0", System.Globalization.CultureInfo.InvariantCulture));
    }

    private string? Get(string key) => _values.TryGetValue(key, out var value) ? value : null;

    private double? GetDouble(string key) =>
        double.TryParse(Get(key), System.Globalization.NumberStyles.Float,
            System.Globalization.CultureInfo.InvariantCulture, out var value)
            ? value
            : null;

    private void Set(string key, string? value)
    {
        if (value is null)
        {
            _values.Remove(key);
        }
        else
        {
            _values[key] = value;
        }

        try
        {
            File.WriteAllText(_filePath, JsonSerializer.Serialize(_values, JsonOptions));
        }
        catch (IOException)
        {
            // 设置文件写不进去不阻塞主流程，下次保存再试。
        }
        catch (UnauthorizedAccessException)
        {
            // 同上：安装目录只读时忽略。
        }
    }

    private static Dictionary<string, string> Load(string path)
    {
        try
        {
            if (File.Exists(path))
            {
                return JsonSerializer.Deserialize<Dictionary<string, string>>(File.ReadAllText(path))
                       ?? new Dictionary<string, string>();
            }
        }
        catch (JsonException)
        {
            // 损坏的设置文件按空配置继续，下次保存覆盖。
        }
        catch (IOException)
        {
            // 读失败同上。
        }

        return new Dictionary<string, string>();
    }
}
