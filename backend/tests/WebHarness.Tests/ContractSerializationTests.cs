using System.Text.Json;
using WebHarness.Api;
using WebHarness.Contracts;

namespace WebHarness.Tests;

/// <summary>
/// Guards the JSON contract the React client parses with zod schemas: camelCase
/// keys, required-but-nullable fields emitted as null, and optional fields omitted
/// rather than emitted as null.
/// </summary>
public sealed class ContractSerializationTests
{
    private static ModelDto Model(string id, long? contextWindow, long? maxOutputTokens) =>
        new(id, "Name", "provider", "upstream", false, [], false,
            contextWindow, maxOutputTokens, 1m, 2m, "openai", false);

    [Fact]
    public void OptionalTokenLimitsAreOmittedWhenUnset()
    {
        var json = JsonSerializer.Serialize(Model("model", null, null), ApiSupport.JsonOptions);

        Assert.Contains("\"id\":\"model\"", json);
        Assert.DoesNotContain("contextWindow", json);
        Assert.DoesNotContain("maxOutputTokens", json);
    }

    [Fact]
    public void SetTokenLimitsAreSerialisedAsNumbers()
    {
        var json = JsonSerializer.Serialize(
            Model("model", 131_072, 8_192), ApiSupport.JsonOptions);

        Assert.Contains("\"contextWindow\":131072", json);
        Assert.Contains("\"maxOutputTokens\":8192", json);
    }

    [Fact]
    public void NullableButRequiredFieldsStayPresent()
    {
        var json = JsonSerializer.Serialize(
            new PortalStateDto(
                "accounts", null, [], [], [], [],
                "0.1.0+abc1234",
                new WebVersionDto("0.1.0", "abc1234", "2026-12-17T00:00:00Z")),
            ApiSupport.JsonOptions);

        Assert.Contains("\"mode\":\"accounts\"", json);
        Assert.Contains("\"account\":null", json);
        // The default encoder escapes '+' as + in JSON strings.
        Assert.Contains("\"serverVersion\":\"0.1.0\\u002Babc1234\"", json);
        Assert.Contains("\"webVersion\":{\"version\":\"0.1.0\",\"gitSha\":\"abc1234\"", json);
    }

    [Fact]
    public void PortalVersionsAreEmittedAsNullWhenWebBuildIsUnknown()
    {
        var json = JsonSerializer.Serialize(
            new PortalStateDto(
                "accounts", null, [], [], [], [], BuildInfo.Version, null),
            ApiSupport.JsonOptions);

        Assert.Contains("\"serverVersion\":", json);
        Assert.Contains("\"webVersion\":null", json);
        Assert.False(string.IsNullOrWhiteSpace(BuildInfo.Version));
    }

    [Fact]
    public void RequiredRequestFieldsCannotBeOmitted()
    {
        // {} must not silently decode to auto-stop off / unlimited budget.
        Assert.Throws<JsonException>(
            () => JsonSerializer.Deserialize<WorkspaceAutoStopRequest>(
                "{}", ApiSupport.JsonOptions));
        Assert.Throws<JsonException>(
            () => JsonSerializer.Deserialize<AccountBudgetRequest>(
                "{}", ApiSupport.JsonOptions));
        Assert.Throws<JsonException>(
            () => JsonSerializer.Deserialize<AccountWorkspaceLimitRequest>(
                "{}", ApiSupport.JsonOptions));
        // Explicit null is still accepted for the nullable fields.
        Assert.Null(JsonSerializer.Deserialize<AccountBudgetRequest>(
            """{"budgetUsd":null}""", ApiSupport.JsonOptions)!.BudgetUsd);
    }

    [Fact]
    public void UnknownRequestPropertiesAreRejected()
    {
        Assert.Throws<JsonException>(
            () => JsonSerializer.Deserialize<LoginRequest>(
                """{"username":"a","password":"b","extra":1}""", ApiSupport.JsonOptions));
    }

    [Theory]
    [InlineData("""{"before":"2026-01-01T00:00:00Z"}""", true)]
    [InlineData("""{"before":"2026-01-01T00:00:00.123Z"}""", true)]
    [InlineData("""{"before":"2026-01-01T00:00:00+02:00"}""", true)]
    [InlineData("""{"before":"2026-01-01"}""", false)]
    public void RetentionDatesMustBeRfc3339(string payload, bool valid)
    {
        var request = JsonSerializer.Deserialize<UsageDeleteRequest>(
            payload, ApiSupport.JsonOptions)!;

        Assert.Equal(valid, ApiSupport.TryTimestamp(request.Before, out _));
    }

    [Fact]
    public void MissingRetentionDateIsRejected()
    {
        // An absent key decodes to null, which the timestamp rule rejects instead of
        // silently meaning "delete everything before year 1".
        var request = JsonSerializer.Deserialize<UsageDeleteRequest>(
            "{}", ApiSupport.JsonOptions)!;

        Assert.Null(request.Before);
        Assert.False(ApiSupport.TryTimestamp(request.Before, out _));
    }

    [Fact]
    public void AccountSettingsMustNameTheirHarnessKey()
    {
        Assert.Throws<JsonException>(
            () => JsonSerializer.Deserialize<AccountSettingRequest>(
                """{"id":"thinking","value":true}""", ApiSupport.JsonOptions));

        var explicitNull = JsonSerializer.Deserialize<AccountSettingRequest>(
            """{"id":"thinking","value":true,"harness":null}""", ApiSupport.JsonOptions);
        Assert.Null(explicitNull!.Harness);
    }

    [Theory]
    [InlineData("AAA=", true)]
    [InlineData("AAAA", true)]
    [InlineData("AAA==AAA", false)]
    [InlineData("A-_=", false)]
    [InlineData("AAA A=", false)]
    [InlineData("", false)]
    public void Base64ArchivesFollowTheBrowserContract(string value, bool valid) =>
        Assert.Equal(valid, Base64Archive.IsValid(value));

    [Fact]
    public void Base64UrlPayloadsAreNoLongerRewritten()
    {
        // "?>" in standard base64 is "Pz4="; the port used to accept "Pz5-" too.
        Assert.False(Base64Archive.IsValid("Pz5-"));
        Assert.True(Base64Archive.IsValid("Pz4="));
    }
}
