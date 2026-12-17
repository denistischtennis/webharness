using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http.Metadata;

namespace WebHarness.Api.Endpoints;

/// <summary>
/// Produces/Accepts route metadata for the OpenAPI document: standard
/// IProducesResponseTypeMetadata/IAcceptsMetadata endpoint metadata with
/// the same semantics as the Microsoft.AspNetCore.OpenApi package
/// extensions, kept local so metadata emission stays explicit next to our
/// Delegate-cast registrations (see ADR 0006).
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
