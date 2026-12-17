using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http.Metadata;

namespace WebHarness.Api.Endpoints;

/// <summary>
/// Produces/Accepts route metadata for the OpenAPI document. These replace
/// the Microsoft.AspNetCore.OpenApi package extensions (dropped in Batch 13
/// because its Microsoft.OpenApi 2.x dependency conflicts with Swashbuckle's
/// 3.x): they add standard IProducesResponseTypeMetadata/IAcceptsMetadata
/// endpoint metadata that Swashbuckle's generator reads, with identical
/// semantics for our Func&lt;HttpContext, Task&gt; handlers.
/// </summary>
internal static class OpenApiMetadataExtensions
{
    public static RouteHandlerBuilder Produces<T>(
        this RouteHandlerBuilder builder, int statusCode = 200) =>
        builder.WithMetadata(new ProducedResponseType(statusCode, typeof(T), ["application/json"]));

    public static RouteHandlerBuilder Produces(
        this RouteHandlerBuilder builder, int statusCode) =>
        builder.WithMetadata(new ProducedResponseType(statusCode, null, []));

    public static RouteHandlerBuilder Accepts<T>(
        this RouteHandlerBuilder builder, string contentType) =>
        builder.WithMetadata(new AcceptedContent(typeof(T), contentType));

    private sealed class ProducedResponseType(
        int statusCode, Type? responseType, string[] contentTypes)
        : IProducesResponseTypeMetadata
    {
        public int StatusCode => statusCode;

        public Type Type => responseType ?? typeof(object);

        public IEnumerable<string> ContentTypes => contentTypes;
    }

    private sealed class AcceptedContent(Type requestType, string contentType) : IAcceptsMetadata
    {
        public Type RequestType => requestType;

        public IReadOnlyList<string> ContentTypes => [contentType];

        public bool IsOptional => false;
    }
}
