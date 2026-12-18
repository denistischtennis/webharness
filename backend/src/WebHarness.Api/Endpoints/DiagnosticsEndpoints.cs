using System.Runtime.InteropServices;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using WebHarness.Contracts;
using WebHarness.Infrastructure;
using WebHarness.Infrastructure.Accounts;
using WebHarness.Infrastructure.Models;
using WebHarness.Infrastructure.Runtime;

namespace WebHarness.Api.Endpoints;

internal static class DiagnosticsEndpoints
{
    public static void MapDiagnosticsEndpoints(this WebApplication app)
    {
        app.MapGet("/api/diagnostics", (Delegate)DiagnosticsAsync).Produces<DiagnosticReportDto>();
        app.MapGet("/api/activity", ActivityAsync);
    }

    private static async Task DiagnosticsAsync(HttpContext context)
    {
        var accounts = context.RequestServices.GetRequiredService<AccountService>();
        var workspaceSvc = context.RequestServices.GetRequiredService<WorkspaceService>();
        var models = context.RequestServices.GetRequiredService<ModelAccountsService>();
        var runtime = context.RequestServices.GetRequiredService<RuntimeClient>();
        var actor = await ApiSupport.AuthenticateAsync(context, accounts);
        if (actor is null) return;

        var workspaces = await workspaceSvc.WorkspacesAsync(actor, context.RequestAborted);
        var reports = new List<DiagnosticWorkspaceDto>(workspaces.Count);
        foreach (var workspace in workspaces)
        {
            var diagnostic = await runtime.CallJsonAsync(
                HttpMethod.Get,
                $"/api/workspaces/{workspace.Id:D}/diagnostic",
                null,
                context.RequestAborted);
            var data = diagnostic.Status == 200 ? diagnostic.Json : null;
            var status = StringValue(data, "status");
            var runner = StringValue(data, "runner");
            var image = StringValue(data, "image");

            JsonElement? details = null;
            if (runner == "ok")
            {
                var runnerDiagnostic = await runtime.CallJsonAsync(
                    HttpMethod.Get,
                    $"/api/workspaces/{workspace.Id:D}/runner-diagnostic",
                    null,
                    context.RequestAborted);
                if (runnerDiagnostic.Status == 200) details = runnerDiagnostic.Json;
            }
            var mcp = StringValue(details, "mcp");
            reports.Add(new DiagnosticWorkspaceDto(
                workspace.Id,
                workspace.Name,
                workspace.Harness,
                status is "running" or "stopped" ? status : "unavailable",
                runner is "ok" or "stopped" or "unavailable" ? runner : "unavailable",
                image,
                StringValue(details, "bundleVersion"),
                StringValue(details, "harnessVersion"),
                mcp is "ok" or "degraded" ? mcp : null));
        }

        var healthy = await models.HealthyAsync(context.RequestAborted);
        var runtimeVersion = await runtime.CallJsonAsync(
            HttpMethod.Get, "/version", null, context.RequestAborted, TimeSpan.FromSeconds(2));
        var runtimeMetricsResult = await runtime.CallJsonAsync(
            HttpMethod.Get, "/metrics", null, context.RequestAborted, TimeSpan.FromSeconds(2));
        var gatewayMetrics = await FetchGatewayMetricsAsync(context);
        var metrics = new MetricsDto(
            context.RequestServices.GetRequiredService<ApiMetrics>().Snapshot(),
            ParseRuntimeMetrics(runtimeMetricsResult),
            gatewayMetrics);
        await ApiSupport.JsonAsync(context, new DiagnosticReportDto(
            DateTimeOffset.UtcNow,
            "ok",
            healthy ? "ok" : "unavailable",
            reports.Any(report => report.Container == "unavailable") ? "degraded" : "ok",
            healthy ? "ok" : "unavailable",
            RuntimeInformation.FrameworkDescription,
            reports,
            BuildInfo.Version,
            StringValue(runtimeVersion.Json, "version"),
            WebVersionReader.Read(),
            metrics));
    }

    private static RuntimeMetricsDto? ParseRuntimeMetrics(RuntimeResult result) =>
        result.Ok && result.Json is { } payload
            ? new RuntimeMetricsDto(
                LongValue(payload, "starts"),
                LongValue(payload, "stops"),
                LongValue(payload, "deletes"),
                LongValue(payload, "idleStops"),
                LongValue(payload, "migrations"))
            : null;

    private static async Task<GatewayMetricsDto?> FetchGatewayMetricsAsync(
        HttpContext context)
    {
        var options = context.RequestServices.GetRequiredService<WebHarnessOptions>();
        try
        {
            using var http = new HttpClient { Timeout = TimeSpan.FromSeconds(2) };
            var text = await http.GetStringAsync(
                $"http://127.0.0.1:{options.ModelGatewayPort}/metrics",
                context.RequestAborted);
            using var document = JsonDocument.Parse(text);
            var payload = document.RootElement;
            return new GatewayMetricsDto(
                LongValue(payload, "requests"),
                LongValue(payload, "upstreamErrors"),
                LongValue(payload, "settlements"),
                LongValue(payload, "reservationsReset"),
                DoubleValue(payload, "averageLatencyMs"),
                LongValue(payload, "settlementFailures"));
        }
        catch (Exception exception) when (
            exception is HttpRequestException or TaskCanceledException or JsonException)
        {
            return null;
        }
    }

    private static long LongValue(JsonElement data, string name) =>
        data.TryGetProperty(name, out var value) && value.TryGetInt64(out var number)
            ? number
            : 0;

    private static double DoubleValue(JsonElement data, string name) =>
        data.TryGetProperty(name, out var value) && value.TryGetDouble(out var number)
            ? number
            : 0;

    private static async Task ActivityAsync(HttpContext context)
    {
        var accounts = context.RequestServices.GetRequiredService<AccountService>();
        var workspaceSvc = context.RequestServices.GetRequiredService<WorkspaceService>();
        var runtime = context.RequestServices.GetRequiredService<RuntimeClient>();
        var actor = await ApiSupport.AuthenticateAsync(context, accounts);
        if (actor is null) return;

        var workspaces = await workspaceSvc.WorkspacesAsync(actor, context.RequestAborted);
        var stoppedSessions = new Dictionary<Guid, NativeSession>();
        var empty = JsonDocument.Parse("[]").RootElement.Clone();
        var reports = new List<object>(workspaces.Count);
        foreach (var workspace in workspaces)
        {
            var status = await runtime.CallJsonAsync(
                HttpMethod.Get,
                $"/api/workspaces/{workspace.Id:D}",
                null,
                context.RequestAborted);
            var running = status.Status == 200 &&
                StringValue(status.Json, "status") == "running";
            if (running)
            {
                var activity = await runtime.CallJsonAsync(
                    HttpMethod.Get,
                    $"/api/workspaces/{workspace.Id:D}/activity",
                    null,
                    context.RequestAborted);
                if (activity.Status == 200 &&
                    activity.Json is { ValueKind: JsonValueKind.Object } payload &&
                    payload.TryGetProperty("sessions", out var sessions) &&
                    sessions.ValueKind == JsonValueKind.Array)
                {
                    foreach (var session in sessions.EnumerateArray())
                    {
                        if (session.ValueKind != JsonValueKind.Object) continue;
                        var id = GuidValue(session, "sessionId");
                        var sessionStatus = StringValue(session, "status");
                        if (id is null || sessionStatus is null) continue;
                        stoppedSessions[id.Value] = new NativeSession(
                            sessionStatus,
                            ArrayValue(session, "tasks"),
                            ArrayValue(session, "subagents"));
                    }
                }
            }

            reports.Add(new
            {
                workspace.Id,
                workspace.Name,
                workspace.Harness,
                status = running ? "running" : "stopped",
                sessions = workspace.Sessions
                    .Where(session => session.ArchivedAt is null)
                    .Select(session =>
                    {
                        var native = stoppedSessions.GetValueOrDefault(session.Id);
                        return new
                        {
                            session.Id,
                            session.Name,
                            status = native?.Status ?? "stopped",
                            tasks = native?.Tasks ?? empty,
                            subagents = native?.Subagents ?? empty,
                        };
                    }).ToList(),
            });
        }

        await ApiSupport.JsonAsync(context, new
        {
            generatedAt = DateTimeOffset.UtcNow,
            workspaces = reports,
        });
    }

    private sealed record NativeSession(
        string Status,
        JsonElement Tasks,
        JsonElement Subagents);

    private static string? StringValue(JsonElement? element, string name) =>
        element is { ValueKind: JsonValueKind.Object } value &&
        value.TryGetProperty(name, out var property) &&
        property.ValueKind == JsonValueKind.String
            ? property.GetString()
            : null;

    private static JsonElement ArrayValue(JsonElement element, string name) =>
        element.TryGetProperty(name, out var property) &&
        property.ValueKind == JsonValueKind.Array
            ? property.Clone()
            : JsonDocument.Parse("[]").RootElement.Clone();

    private static Guid? GuidValue(JsonElement element, string name) =>
        element.TryGetProperty(name, out var property) &&
        property.ValueKind == JsonValueKind.String &&
        Guid.TryParse(property.GetString(), out var id)
            ? id
            : null;
}
