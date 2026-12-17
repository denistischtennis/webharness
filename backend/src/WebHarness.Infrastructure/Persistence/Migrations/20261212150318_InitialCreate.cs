using System;
using Microsoft.EntityFrameworkCore.Migrations;
using Npgsql.EntityFrameworkCore.PostgreSQL.Metadata;

#nullable disable

namespace WebHarness.Infrastructure.Persistence.Migrations
{
    /// <inheritdoc />
    public partial class InitialCreate : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.EnsureSchema(
                name: "public");

            // The model gateway tables predate the EF Core backend. Create them
            // when absent and keep their data when this migration runs against
            // an existing accounts-mode deployment.
            migrationBuilder.Sql("""
                CREATE TABLE IF NOT EXISTS public.account_models (
                    account_id uuid NOT NULL,
                    budget_usd numeric(14,6),
                    spend_usd numeric(14,6) NOT NULL DEFAULT 0,
                    reserved_usd numeric(14,6) NOT NULL DEFAULT 0,
                    credentials_active boolean NOT NULL DEFAULT false,
                    CONSTRAINT pk_account_models PRIMARY KEY (account_id),
                    CONSTRAINT account_models_budget_check CHECK (budget_usd IS NULL OR budget_usd >= 0),
                    CONSTRAINT account_models_spend_check CHECK (spend_usd >= 0 AND reserved_usd >= 0)
                );

                CREATE TABLE IF NOT EXISTS public.custom_providers (
                    account_id uuid NOT NULL,
                    provider_id text NOT NULL,
                    name text NOT NULL,
                    base_url text NOT NULL,
                    api_format text NOT NULL DEFAULT 'openai',
                    auth text NOT NULL,
                    models_json text NOT NULL,
                    updated_at timestamp with time zone NOT NULL DEFAULT now(),
                    CONSTRAINT pk_custom_providers PRIMARY KEY (account_id, provider_id),
                    CONSTRAINT custom_providers_auth_check CHECK (auth IN ('api_key', 'none')),
                    CONSTRAINT custom_providers_format_check CHECK (api_format IN ('openai', 'anthropic'))
                );

                CREATE TABLE IF NOT EXISTS public.model_workspaces (
                    workspace_id uuid NOT NULL,
                    account_id uuid NOT NULL,
                    created_at timestamp with time zone NOT NULL DEFAULT now(),
                    harness text NOT NULL DEFAULT 'omp',
                    CONSTRAINT pk_model_workspaces PRIMARY KEY (workspace_id)
                );

                CREATE TABLE IF NOT EXISTS public.provider_connections (
                    account_id uuid NOT NULL,
                    provider_id text NOT NULL,
                    auth text NOT NULL,
                    credential text NOT NULL,
                    created_at timestamp with time zone NOT NULL DEFAULT now(),
                    CONSTRAINT pk_provider_connections PRIMARY KEY (account_id, provider_id),
                    CONSTRAINT provider_connections_auth_check CHECK (auth IN ('api_key', 'oauth'))
                );

                CREATE TABLE IF NOT EXISTS public.usage_events (
                    id uuid NOT NULL,
                    at timestamp with time zone NOT NULL DEFAULT now(),
                    account_id uuid NOT NULL,
                    workspace_id uuid NOT NULL,
                    model text NOT NULL,
                    input_tokens integer,
                    output_tokens integer,
                    cost_usd numeric(14,6) NOT NULL,
                    CONSTRAINT pk_usage_events PRIMARY KEY (id),
                    CONSTRAINT usage_events_cost_check CHECK (cost_usd >= 0),
                    CONSTRAINT usage_events_tokens_check CHECK (
                        (input_tokens IS NULL OR input_tokens >= 0)
                        AND (output_tokens IS NULL OR output_tokens >= 0)
                    )
                );

                CREATE TABLE IF NOT EXISTS public.workspace_spend (
                    workspace_id uuid NOT NULL,
                    spend_usd numeric(14,6) NOT NULL DEFAULT 0,
                    CONSTRAINT pk_workspace_spend PRIMARY KEY (workspace_id),
                    CONSTRAINT workspace_spend_check CHECK (spend_usd >= 0)
                );

                CREATE INDEX IF NOT EXISTS ix_model_workspaces_account_id
                    ON public.model_workspaces (account_id);
                CREATE INDEX IF NOT EXISTS ix_usage_events_account_id_at
                    ON public.usage_events (account_id, at DESC);
                """);

            migrationBuilder.CreateTable(
                name: "accounts",
                schema: "public",
                columns: table => new
                {
                    id = table.Column<Guid>(type: "uuid", nullable: false),
                    username = table.Column<string>(type: "character varying(64)", maxLength: 64, nullable: false),
                    role = table.Column<string>(type: "character varying(16)", maxLength: 16, nullable: false),
                    password_hash = table.Column<string>(type: "text", nullable: false),
                    password_scheme = table.Column<string>(type: "text", nullable: false),
                    salt = table.Column<string>(type: "text", nullable: false),
                    disabled = table.Column<bool>(type: "boolean", nullable: false),
                    workspace_limit = table.Column<int>(type: "integer", nullable: true),
                    created_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("pk_accounts", x => x.id);
                    table.CheckConstraint("accounts_role_check", "role IN ('admin', 'owner')");
                    table.CheckConstraint("accounts_workspace_limit_check", "workspace_limit IS NULL OR workspace_limit >= 0");
                });

            migrationBuilder.CreateTable(
                name: "audit",
                schema: "public",
                columns: table => new
                {
                    id = table.Column<long>(type: "bigint", nullable: false)
                        .Annotation("Npgsql:ValueGenerationStrategy", NpgsqlValueGenerationStrategy.IdentityAlwaysColumn),
                    at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false),
                    actor_username = table.Column<string>(type: "character varying(64)", maxLength: 64, nullable: false),
                    action = table.Column<string>(type: "character varying(100)", maxLength: 100, nullable: false),
                    target = table.Column<string>(type: "character varying(200)", maxLength: 200, nullable: false),
                    outcome = table.Column<string>(type: "character varying(16)", maxLength: 16, nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("pk_audit", x => x.id);
                    table.CheckConstraint("audit_outcome_check", "outcome IN ('success', 'denied', 'failed')");
                });

            migrationBuilder.CreateTable(
                name: "global_assets",
                schema: "public",
                columns: table => new
                {
                    id = table.Column<Guid>(type: "uuid", nullable: false),
                    account_id = table.Column<Guid>(type: "uuid", nullable: false),
                    kind = table.Column<string>(type: "character varying(16)", maxLength: 16, nullable: false),
                    name = table.Column<string>(type: "character varying(64)", maxLength: 64, nullable: false),
                    metadata_json = table.Column<string>(type: "jsonb", nullable: false),
                    preloaded = table.Column<bool>(type: "boolean", nullable: false),
                    enabled = table.Column<bool>(type: "boolean", nullable: false),
                    sha256 = table.Column<string>(type: "character varying(64)", maxLength: 64, nullable: false),
                    size = table.Column<long>(type: "bigint", nullable: false),
                    storage_path = table.Column<string>(type: "character varying(1024)", maxLength: 1024, nullable: false),
                    updated_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("pk_global_assets", x => x.id);
                });

            migrationBuilder.CreateTable(
                name: "invitations",
                schema: "public",
                columns: table => new
                {
                    token_hash = table.Column<string>(type: "character varying(64)", maxLength: 64, nullable: false),
                    username = table.Column<string>(type: "character varying(64)", maxLength: 64, nullable: false),
                    role = table.Column<string>(type: "character varying(16)", maxLength: 16, nullable: false),
                    expires_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("pk_invitations", x => x.token_hash);
                    table.CheckConstraint("invitations_role_check", "role IN ('admin', 'owner')");
                });

            migrationBuilder.CreateTable(
                name: "account_harness_settings",
                schema: "public",
                columns: table => new
                {
                    account_id = table.Column<Guid>(type: "uuid", nullable: false),
                    harness = table.Column<string>(type: "character varying(32)", maxLength: 32, nullable: false),
                    settings = table.Column<string>(type: "jsonb", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("pk_account_harness_settings", x => new { x.account_id, x.harness });
                    table.ForeignKey(
                        name: "fk_account_harness_settings_accounts_account_id",
                        column: x => x.account_id,
                        principalSchema: "public",
                        principalTable: "accounts",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Cascade);
                });

            migrationBuilder.CreateTable(
                name: "account_sessions",
                schema: "public",
                columns: table => new
                {
                    token_hash = table.Column<string>(type: "character varying(64)", maxLength: 64, nullable: false),
                    account_id = table.Column<Guid>(type: "uuid", nullable: false),
                    expires_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("pk_account_sessions", x => x.token_hash);
                    table.ForeignKey(
                        name: "fk_account_sessions_accounts_account_id",
                        column: x => x.account_id,
                        principalSchema: "public",
                        principalTable: "accounts",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Cascade);
                });

            migrationBuilder.CreateTable(
                name: "vpns",
                schema: "public",
                columns: table => new
                {
                    id = table.Column<Guid>(type: "uuid", nullable: false),
                    account_id = table.Column<Guid>(type: "uuid", nullable: false),
                    name = table.Column<string>(type: "character varying(80)", maxLength: 80, nullable: false),
                    config = table.Column<string>(type: "text", nullable: false),
                    auth = table.Column<string>(type: "text", nullable: false),
                    created_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("pk_vpns", x => x.id);
                    table.ForeignKey(
                        name: "fk_vpns_accounts_account_id",
                        column: x => x.account_id,
                        principalSchema: "public",
                        principalTable: "accounts",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Cascade);
                });

            migrationBuilder.CreateTable(
                name: "workspaces",
                schema: "public",
                columns: table => new
                {
                    id = table.Column<Guid>(type: "uuid", nullable: false),
                    owner_id = table.Column<Guid>(type: "uuid", nullable: false),
                    name = table.Column<string>(type: "character varying(80)", maxLength: 80, nullable: false),
                    harness = table.Column<string>(type: "character varying(32)", maxLength: 32, nullable: false),
                    isolation = table.Column<string>(type: "character varying(16)", maxLength: 16, nullable: false),
                    auto_stop = table.Column<bool>(type: "boolean", nullable: false),
                    ports = table.Column<string>(type: "jsonb", nullable: false),
                    vpn_id = table.Column<Guid>(type: "uuid", nullable: true),
                    vpn_enabled = table.Column<bool>(type: "boolean", nullable: false),
                    provisioning_state = table.Column<string>(type: "character varying(32)", maxLength: 32, nullable: false),
                    provisioning_phase = table.Column<string>(type: "character varying(32)", maxLength: 32, nullable: false),
                    provisioning_error = table.Column<string>(type: "character varying(500)", maxLength: 500, nullable: true),
                    created_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false),
                    xmin = table.Column<uint>(type: "xid", rowVersion: true, nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("pk_workspaces", x => x.id);
                    table.CheckConstraint("workspaces_harness_check", "harness IN ('omp', 'grok')");
                    table.CheckConstraint("workspaces_isolation_check", "isolation IN ('sandbox', 'container')");
                    table.ForeignKey(
                        name: "fk_workspaces_accounts_owner_id",
                        column: x => x.owner_id,
                        principalSchema: "public",
                        principalTable: "accounts",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Restrict);
                    table.ForeignKey(
                        name: "fk_workspaces_vpns_vpn_id",
                        column: x => x.vpn_id,
                        principalSchema: "public",
                        principalTable: "vpns",
                        principalColumn: "id",
                        onDelete: ReferentialAction.SetNull);
                });

            migrationBuilder.CreateTable(
                name: "workspace_sessions",
                schema: "public",
                columns: table => new
                {
                    id = table.Column<Guid>(type: "uuid", nullable: false),
                    workspace_id = table.Column<Guid>(type: "uuid", nullable: false),
                    name = table.Column<string>(type: "character varying(80)", maxLength: 80, nullable: false),
                    created_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false),
                    archived_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: true),
                    folder = table.Column<string>(type: "character varying(1024)", maxLength: 1024, nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("pk_workspace_sessions", x => x.id);
                    table.ForeignKey(
                        name: "fk_workspace_sessions_workspaces_workspace_id",
                        column: x => x.workspace_id,
                        principalSchema: "public",
                        principalTable: "workspaces",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Cascade);
                });

            migrationBuilder.CreateIndex(
                name: "ix_account_sessions_account_id_expires_at",
                schema: "public",
                table: "account_sessions",
                columns: new[] { "account_id", "expires_at" });

            migrationBuilder.CreateIndex(
                name: "ix_accounts_username",
                schema: "public",
                table: "accounts",
                column: "username",
                unique: true);

            migrationBuilder.CreateIndex(
                name: "ix_audit_id",
                schema: "public",
                table: "audit",
                column: "id",
                descending: new bool[0]);

            migrationBuilder.CreateIndex(
                name: "ix_global_assets_account_id_kind_name",
                schema: "public",
                table: "global_assets",
                columns: new[] { "account_id", "kind", "name" },
                unique: true);

            migrationBuilder.CreateIndex(
                name: "ix_invitations_username",
                schema: "public",
                table: "invitations",
                column: "username",
                unique: true);

            migrationBuilder.CreateIndex(
                name: "ix_vpns_account_id",
                schema: "public",
                table: "vpns",
                column: "account_id");

            migrationBuilder.CreateIndex(
                name: "ix_workspace_sessions_workspace_id_archived_at_created_at_id",
                schema: "public",
                table: "workspace_sessions",
                columns: new[] { "workspace_id", "archived_at", "created_at", "id" });

            migrationBuilder.CreateIndex(
                name: "ix_workspaces_owner_id",
                schema: "public",
                table: "workspaces",
                column: "owner_id");

            migrationBuilder.CreateIndex(
                name: "ix_workspaces_vpn_id",
                schema: "public",
                table: "workspaces",
                column: "vpn_id");
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropTable(
                name: "account_harness_settings",
                schema: "public");

            migrationBuilder.DropTable(
                name: "account_sessions",
                schema: "public");

            migrationBuilder.DropTable(
                name: "audit",
                schema: "public");

            migrationBuilder.DropTable(
                name: "global_assets",
                schema: "public");

            migrationBuilder.DropTable(
                name: "invitations",
                schema: "public");

            migrationBuilder.DropTable(
                name: "workspace_sessions",
                schema: "public");

            migrationBuilder.DropTable(
                name: "workspaces",
                schema: "public");

            migrationBuilder.DropTable(
                name: "vpns",
                schema: "public");

            migrationBuilder.DropTable(
                name: "accounts",
                schema: "public");
        }
    }
}
