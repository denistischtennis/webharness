using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace WebHarness.Infrastructure.Persistence.Migrations
{
    /// <inheritdoc />
    public partial class DropGlobalAssetsAndConvergeGatewaySchema : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            // Converge pre-existing TS-era gateway tables: InitialCreate uses
            // CREATE TABLE IF NOT EXISTS, which never adds columns a table
            // predates (the TS host re-added them on every boot). Idempotent.
            migrationBuilder.Sql("""
                ALTER TABLE public.account_models
                    ADD COLUMN IF NOT EXISTS budget_usd numeric(14,6),
                    ADD COLUMN IF NOT EXISTS spend_usd numeric(14,6) NOT NULL DEFAULT 0,
                    ADD COLUMN IF NOT EXISTS reserved_usd numeric(14,6) NOT NULL DEFAULT 0,
                    ADD COLUMN IF NOT EXISTS credentials_active boolean NOT NULL DEFAULT false;

                ALTER TABLE public.custom_providers
                    ADD COLUMN IF NOT EXISTS name text NOT NULL DEFAULT '',
                    ADD COLUMN IF NOT EXISTS base_url text NOT NULL DEFAULT '',
                    ADD COLUMN IF NOT EXISTS api_format text NOT NULL DEFAULT 'openai',
                    ADD COLUMN IF NOT EXISTS auth text NOT NULL DEFAULT 'api_key',
                    ADD COLUMN IF NOT EXISTS models_json text NOT NULL DEFAULT '[]',
                    ADD COLUMN IF NOT EXISTS updated_at timestamp with time zone NOT NULL DEFAULT now();

                ALTER TABLE public.model_workspaces
                    ADD COLUMN IF NOT EXISTS account_id uuid NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000',
                    ADD COLUMN IF NOT EXISTS created_at timestamp with time zone NOT NULL DEFAULT now(),
                    ADD COLUMN IF NOT EXISTS harness text NOT NULL DEFAULT 'omp';

                ALTER TABLE public.provider_connections
                    ADD COLUMN IF NOT EXISTS auth text NOT NULL DEFAULT 'api_key',
                    ADD COLUMN IF NOT EXISTS credential text NOT NULL DEFAULT '',
                    ADD COLUMN IF NOT EXISTS created_at timestamp with time zone NOT NULL DEFAULT now();

                ALTER TABLE public.usage_events
                    ADD COLUMN IF NOT EXISTS account_id uuid NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000',
                    ADD COLUMN IF NOT EXISTS workspace_id uuid NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000',
                    ADD COLUMN IF NOT EXISTS at timestamp with time zone NOT NULL DEFAULT now(),
                    ADD COLUMN IF NOT EXISTS model text NOT NULL DEFAULT '',
                    ADD COLUMN IF NOT EXISTS input_tokens integer,
                    ADD COLUMN IF NOT EXISTS output_tokens integer,
                    ADD COLUMN IF NOT EXISTS cost_usd numeric(14,6) NOT NULL DEFAULT 0;

                ALTER TABLE public.workspace_spend
                    ADD COLUMN IF NOT EXISTS spend_usd numeric(14,6) NOT NULL DEFAULT 0;

                CREATE INDEX IF NOT EXISTS ix_model_workspaces_account_id
                    ON public.model_workspaces (account_id);
                CREATE INDEX IF NOT EXISTS ix_usage_events_account_id_at
                    ON public.usage_events (account_id, at DESC);
                """);

            // The global_assets registry was created but never used (global
            // assets remain file-based); drop the dead schema.
            migrationBuilder.DropTable(
                name: "global_assets",
                schema: "public");
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            // Column convergence is intentionally one-way (added columns are
            // harmless to older code); only the table drop is reversed below.

            migrationBuilder.CreateTable(
                name: "global_assets",
                schema: "public",
                columns: table => new
                {
                    id = table.Column<Guid>(type: "uuid", nullable: false),
                    account_id = table.Column<Guid>(type: "uuid", nullable: false),
                    enabled = table.Column<bool>(type: "boolean", nullable: false),
                    kind = table.Column<string>(type: "character varying(16)", maxLength: 16, nullable: false),
                    metadata_json = table.Column<string>(type: "jsonb", nullable: false),
                    name = table.Column<string>(type: "character varying(64)", maxLength: 64, nullable: false),
                    preloaded = table.Column<bool>(type: "boolean", nullable: false),
                    sha256 = table.Column<string>(type: "character varying(64)", maxLength: 64, nullable: false),
                    size = table.Column<long>(type: "bigint", nullable: false),
                    storage_path = table.Column<string>(type: "character varying(1024)", maxLength: 1024, nullable: false),
                    updated_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("pk_global_assets", x => x.id);
                });

            migrationBuilder.CreateIndex(
                name: "ix_global_assets_account_id_kind_name",
                schema: "public",
                table: "global_assets",
                columns: new[] { "account_id", "kind", "name" },
                unique: true);
        }
    }
}
