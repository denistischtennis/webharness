using System.Buffers.Binary;
using System.Security.Cryptography;
using System.Text;

namespace WebHarness.Infrastructure.Security;

/// <summary>RFC 7914 scrypt, used only to verify legacy Node password hashes.</summary>
public static class Scrypt
{
    public static byte[] DeriveKey(string password, byte[] salt, int n, int r, int p, int length)
    {
        if (n <= 1 || (n & (n - 1)) != 0)
            throw new ArgumentException("N must be a power of two greater than one.", nameof(n));
        if (r <= 0 || p <= 0)
            throw new ArgumentException("r and p must be positive.");

        var passwordBytes = Encoding.UTF8.GetBytes(password);
        var blockBytes = 128L * r;
        if (blockBytes > int.MaxValue)
            throw new ArgumentException("Parameters are too large.", nameof(r));

        var block = Rfc2898DeriveBytes.Pbkdf2(
            passwordBytes, salt, 1, HashAlgorithmName.SHA256, checked((int)blockBytes * p));
        var buffer = block;
        var x = new uint[32 * r];
        var y = new uint[32 * r];
        for (var index = 0; index < p; index++)
        {
            var slice = buffer.AsSpan(index * (int)blockBytes, (int)blockBytes);
            RoMix(slice, n, r, x, y);
        }

        return Rfc2898DeriveBytes.Pbkdf2(passwordBytes, buffer, 1, HashAlgorithmName.SHA256, length);
    }

    private static void RoMix(Span<byte> block, int n, int r, uint[] x, uint[] y)
    {
        var words = 32 * r;
        for (var index = 0; index < words; index++)
            x[index] = BinaryPrimitives.ReadUInt32LittleEndian(block[(index * 4)..]);

        var v = new uint[checked(n * words)];
        for (var index = 0; index < n; index++)
        {
            x.CopyTo(v.AsSpan(index * words, words));
            BlockMix(x, y, r);
            (x, y) = (y, x);
        }

        for (var index = 0; index < n; index++)
        {
            var offset = (int)(Integerify(x, r) & (uint)(n - 1));
            Xor(x, v.AsSpan(offset * words, words));
            BlockMix(x, y, r);
            (x, y) = (y, x);
        }

        for (var index = 0; index < words; index++)
            BinaryPrimitives.WriteUInt32LittleEndian(block[(index * 4)..], x[index]);
    }

    private static void BlockMix(ReadOnlySpan<uint> input, Span<uint> output, int r)
    {
        Span<uint> x = stackalloc uint[16];
        input.Slice((2 * r - 1) * 16, 16).CopyTo(x);
        for (var index = 0; index < 2 * r; index++)
        {
            Xor(x, input.Slice(index * 16, 16));
            Salsa208(x);
            var destination = index % 2 == 0 ? index / 2 : r + index / 2;
            x.CopyTo(output.Slice(destination * 16, 16));
        }
    }

    private static void Xor(Span<uint> target, ReadOnlySpan<uint> other)
    {
        for (var index = 0; index < target.Length; index++)
            target[index] ^= other[index];
    }

    private static uint Integerify(ReadOnlySpan<uint> block, int r)
    {
        return block[(2 * r - 1) * 16];
    }

    private static void Salsa208(Span<uint> block)
    {
        var x = new uint[16];
        block[..16].CopyTo(x);
        for (var round = 0; round < 8; round += 2)
        {
            x[4] ^= Rotate(x[0] + x[12], 7);
            x[8] ^= Rotate(x[4] + x[0], 9);
            x[12] ^= Rotate(x[8] + x[4], 13);
            x[0] ^= Rotate(x[12] + x[8], 18);
            x[9] ^= Rotate(x[5] + x[1], 7);
            x[13] ^= Rotate(x[9] + x[5], 9);
            x[1] ^= Rotate(x[13] + x[9], 13);
            x[5] ^= Rotate(x[1] + x[13], 18);
            x[14] ^= Rotate(x[10] + x[6], 7);
            x[2] ^= Rotate(x[14] + x[10], 9);
            x[6] ^= Rotate(x[2] + x[14], 13);
            x[10] ^= Rotate(x[6] + x[2], 18);
            x[3] ^= Rotate(x[15] + x[11], 7);
            x[7] ^= Rotate(x[3] + x[15], 9);
            x[11] ^= Rotate(x[7] + x[3], 13);
            x[15] ^= Rotate(x[11] + x[7], 18);
            x[1] ^= Rotate(x[0] + x[3], 7);
            x[2] ^= Rotate(x[1] + x[0], 9);
            x[3] ^= Rotate(x[2] + x[1], 13);
            x[0] ^= Rotate(x[3] + x[2], 18);
            x[6] ^= Rotate(x[5] + x[4], 7);
            x[7] ^= Rotate(x[6] + x[5], 9);
            x[4] ^= Rotate(x[7] + x[6], 13);
            x[5] ^= Rotate(x[4] + x[7], 18);
            x[11] ^= Rotate(x[10] + x[9], 7);
            x[8] ^= Rotate(x[11] + x[10], 9);
            x[9] ^= Rotate(x[8] + x[11], 13);
            x[10] ^= Rotate(x[9] + x[8], 18);
            x[12] ^= Rotate(x[15] + x[14], 7);
            x[13] ^= Rotate(x[12] + x[15], 9);
            x[14] ^= Rotate(x[13] + x[12], 13);
            x[15] ^= Rotate(x[14] + x[13], 18);
        }

        for (var index = 0; index < 16; index++)
            block[index] += x[index];
    }

    private static uint Rotate(uint value, int bits) =>
        (value << bits) | (value >> (32 - bits));
}
