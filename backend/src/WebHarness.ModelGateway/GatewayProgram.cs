namespace WebHarness.ModelGateway;

/// <summary>
/// Entry-point marker so integration tests can host the gateway process with
/// <c>WebApplicationFactory</c> (the synthesized top-level Program is global,
/// which would collide with the API's).
/// </summary>
public sealed class GatewayProgram;
