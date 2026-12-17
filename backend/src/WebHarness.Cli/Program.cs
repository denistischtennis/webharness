using System.Globalization;
using System.Text.RegularExpressions;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using WebHarness.Contracts;
using WebHarness.Infrastructure;
using WebHarness.Infrastructure.Accounts;
using WebHarness.Infrastructure.Security;

if (args.Length == 0 || args[0] is "-h" or "--help")
{
    Console.WriteLine("""
        Usage: webharness <command>

        Commands:
          migrate-legacy   Import account-mode state from the legacy SQLite database.
                           Optional: --sqlite <path> (default: WH_STATE_DIR/accounts.sqlite)
          create-admin     Create the initial administrator account.
          migrate          Apply EF Core database migrations.
          rotate-credential-key
                           Re-seal provider credentials and VPN secrets from
                           WH_CREDENTIAL_KEY_PREVIOUS to WH_CREDENTIAL_KEY.

        create-admin takes one argument: webharness create-admin <username>
        """);
    return 0;
}

var configuration = new ConfigurationBuilder()
    .AddEnvironmentVariables()
    .Build();
var options = WebHarnessOptions.FromConfiguration(configuration);

var services = new ServiceCollection();
services.AddSingleton(options);
services.AddSingleton(TimeProvider.System);
services.AddSingleton<PasswordService>();
services.AddSingleton<ISecretBox>(new AesGcmSecretBox(options.CredentialKey));
services.AddScoped<AccountsService>();
services.AddScoped<LegacyMigration>();
services.AddWebHarnessData(options);
await using var provider = services.BuildServiceProvider();

switch (args[0])
{
    case "migrate":
        await using (var scope = provider.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<WebHarnessDbContext>();
            await DatabaseMigrator.MigrateAsync(db, CancellationToken.None);
        }
        Console.WriteLine("Database migrations applied.");
        return 0;

    case "create-admin":
        if (args.Length != 2)
        {
            Console.Error.WriteLine("Usage: webharness create-admin <username>");
            return 2;
        }
        var username = args[1].Trim().ToLowerInvariant();
        if (username.Length is < 1 or > Limits.UsernameMax ||
            !Regex.IsMatch(username, "^[a-z0-9][a-z0-9._-]*$"))
        {
            Console.Error.WriteLine("Invalid administrator username.");
            return 2;
        }
        options.ValidateStateDirectory();
        await using (var scope = provider.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<WebHarnessDbContext>();
            await DatabaseMigrator.MigrateAsync(db, CancellationToken.None);
            var accounts = scope.ServiceProvider.GetRequiredService<AccountsService>();
            var invitation = await accounts.BootstrapAdminAsync(
                username, CancellationToken.None);
            if (invitation is null)
            {
                Console.Error.WriteLine(
                    "An administrator or account with this username exists.");
                return 1;
            }
            var expiresAt = invitation.ExpiresAt.UtcDateTime
                .ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);
            Console.WriteLine(
                $"Administrator invitation (expires {expiresAt}):\n{invitation.Code}");
        }
        return 0;

    case "migrate-legacy":
        string? sqlitePath = null;
        for (var index = 1; index < args.Length; index++)
        {
            if (args[index] != "--sqlite" || index + 1 >= args.Length)
            {
                Console.Error.WriteLine(
                    "Usage: webharness migrate-legacy [--sqlite <path>]");
                return 2;
            }
            sqlitePath = args[++index];
        }
        options.ValidateStateDirectory();
        await using (var scope = provider.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<WebHarnessDbContext>();
            await DatabaseMigrator.MigrateAsync(db, CancellationToken.None);
            var migration = scope.ServiceProvider.GetRequiredService<LegacyMigration>();
            var report = await migration.RunAsync(sqlitePath, CancellationToken.None);
            Console.WriteLine("Legacy migration complete.");
            Console.WriteLine($"  accounts:          {report.Accounts} imported, {report.AccountsSkipped} kept existing");
            Console.WriteLine($"  workspaces:        {report.Workspaces}");
            Console.WriteLine($"  workspace sessions:{report.WorkspaceSessions,4}");
            Console.WriteLine($"  VPNs:              {report.Vpns}");
            Console.WriteLine($"  harness settings:  {report.HarnessSettings}");
            Console.WriteLine($"  invitations:       {report.Invitations}");
            Console.WriteLine($"  login sessions:    {report.Sessions}");
            Console.WriteLine($"  audit entries:     {report.AuditEntries}");
            foreach (var warning in report.Warnings)
                Console.Error.WriteLine($"warning: {warning}");
        }
        return 0;

    case "rotate-credential-key":
        {
            var previous = configuration["WH_CREDENTIAL_KEY_PREVIOUS"];
            if (string.IsNullOrWhiteSpace(previous))
            {
                Console.Error.WriteLine(
                    "WH_CREDENTIAL_KEY_PREVIOUS must contain the currently configured credential key.");
                return 2;
            }
            if (string.Equals(previous, options.CredentialKey, StringComparison.Ordinal))
            {
                Console.Error.WriteLine(
                    "WH_CREDENTIAL_KEY_PREVIOUS must differ from WH_CREDENTIAL_KEY.");
                return 2;
            }

            ISecretBox oldBox;
            try
            {
                oldBox = new AesGcmSecretBox(previous);
            }
            catch (InvalidOperationException exception)
            {
                Console.Error.WriteLine(exception.Message);
                return 2;
            }

            options.ValidateStateDirectory();
            await using (var scope = provider.CreateAsyncScope())
            {
                var db = scope.ServiceProvider.GetRequiredService<WebHarnessDbContext>();
                await DatabaseMigrator.MigrateAsync(db, CancellationToken.None);
                var newBox = scope.ServiceProvider.GetRequiredService<ISecretBox>();
                var rotation = new CredentialRotationService(db, oldBox, newBox);
                try
                {
                    var result = await rotation.RotateAsync(CancellationToken.None);
                    Console.WriteLine(
                        $"Credential rotation complete: {result.ProviderCredentials} provider credentials, " +
                        $"{result.VpnValues} VPN values resealed.");
                }
                catch (InvalidOperationException exception)
                {
                    Console.Error.WriteLine($"Credential rotation failed: {exception.Message}");
                    return 1;
                }
            }
            return 0;
        }

    default:
        Console.Error.WriteLine($"Unknown command: {args[0]}");
        return 2;
}
