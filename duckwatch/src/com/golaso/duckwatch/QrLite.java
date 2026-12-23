package com.golaso.duckwatch;

import android.graphics.Bitmap;

import java.nio.charset.StandardCharsets;

/**
 * Компактный QR-энкодер без зависимостей (Byte mode, EC Level L, версии 1–4).
 * До 78 байт UTF-8 (хватает на любой LAN-URL с PIN вида http://192.168.x.x:8765/?pin=4821).
 */
final class QrLite {

    private static final int[] EXP = new int[512];
    private static final int[] LOG = new int[256];

    // [version] (1..4): total codewords, EC codewords (1 block, EC-L), alignment center (0 if none)
    private static final int[] DATA_CW  = {0, 19, 34, 55, 80};
    private static final int[] EC_CW    = {0,  7, 10, 15, 20};
    private static final int[] ALIGN_C  = {0,  0, 18, 22, 26};

    static {
        int x = 1;
        for (int i = 0; i < 255; i++) {
            EXP[i] = x;
            LOG[x] = i;
            x <<= 1;
            if (x >= 256) x ^= 0x11D;
        }
        for (int i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
    }

    private QrLite() { }

    static Bitmap encodeBitmap(String text, int targetPx) {
        boolean[][] m = encode(text);
        int n = m.length;
        int quiet = 4;
        int total = n + quiet * 2;
        int scale = Math.max(2, targetPx / total);
        int size = total * scale;
        int[] pixels = new int[size * size];
        final int WHITE = 0xFFFFFFFF;
        final int BLACK = 0xFF111018;
        java.util.Arrays.fill(pixels, WHITE);
        for (int y = 0; y < n; y++) {
            int py0 = (y + quiet) * scale;
            for (int x = 0; x < n; x++) {
                if (!m[y][x]) continue;
                int px0 = (x + quiet) * scale;
                for (int dy = 0; dy < scale; dy++) {
                    int row = (py0 + dy) * size + px0;
                    for (int dx = 0; dx < scale; dx++) {
                        pixels[row + dx] = BLACK;
                    }
                }
            }
        }
        return Bitmap.createBitmap(pixels, size, size, Bitmap.Config.ARGB_8888);
    }

    static boolean[][] encode(String text) {
        byte[] data = text.getBytes(StandardCharsets.UTF_8);
        int ver = 0;
        for (int v = 1; v <= 4; v++) {
            if (data.length <= DATA_CW[v] - 2) { ver = v; break; }
        }
        if (ver == 0) throw new IllegalArgumentException("QR text too long: " + data.length);

        int dataCap = DATA_CW[ver];
        int ecLen = EC_CW[ver];
        byte[] cw = new byte[dataCap + ecLen];

        // Bitstream: mode 0100 (4) + len (8) + data (8*n) + terminator (<=4) + padding
        int bitPos = 0;
        writeBits(cw, bitPos, 0b0100, 4); bitPos += 4;
        writeBits(cw, bitPos, data.length, 8); bitPos += 8;
        for (byte b : data) {
            writeBits(cw, bitPos, b & 0xFF, 8);
            bitPos += 8;
        }
        int remBits = Math.min(4, dataCap * 8 - bitPos);
        writeBits(cw, bitPos, 0, remBits);
        bitPos += remBits;
        if ((bitPos & 7) != 0) bitPos = (bitPos + 7) & ~7;
        int bytePos = bitPos / 8;
        boolean alt = true;
        while (bytePos < dataCap) {
            cw[bytePos++] = (byte) (alt ? 0xEC : 0x11);
            alt = !alt;
        }

        byte[] ec = rsCompute(cw, dataCap, ecLen);
        System.arraycopy(ec, 0, cw, dataCap, ecLen);

        int size = 17 + 4 * ver;
        boolean[][] best = null;
        int bestPenalty = Integer.MAX_VALUE;
        for (int mask = 0; mask < 8; mask++) {
            boolean[][] mat = buildMatrix(ver, size, cw, mask);
            int p = penalty(mat, size);
            if (p < bestPenalty) {
                bestPenalty = p;
                best = mat;
            }
        }
        return best;
    }

    private static void writeBits(byte[] buf, int bitPos, int val, int nBits) {
        for (int i = nBits - 1; i >= 0; i--) {
            int bit = (val >> i) & 1;
            int idx = bitPos++;
            if (bit != 0) buf[idx >> 3] |= (1 << (7 - (idx & 7)));
        }
    }

    private static byte[] rsCompute(byte[] data, int dataLen, int ecLen) {
        // Generator polynomial (x - a^0)(x - a^1)...(x - a^(ecLen-1))
        int[] gen = new int[ecLen + 1];
        gen[0] = 1;
        for (int i = 0; i < ecLen; i++) {
            for (int j = i + 1; j >= 1; j--) {
                gen[j] ^= (gen[j - 1] == 0) ? 0 : EXP[LOG[gen[j - 1]] + i];
            }
        }
        int[] rem = new int[ecLen];
        for (int i = 0; i < dataLen; i++) {
            int factor = (data[i] & 0xFF) ^ rem[0];
            System.arraycopy(rem, 1, rem, 0, ecLen - 1);
            rem[ecLen - 1] = 0;
            if (factor != 0) {
                int lf = LOG[factor];
                for (int j = 0; j < ecLen; j++) {
                    if (gen[j + 1] != 0) rem[j] ^= EXP[LOG[gen[j + 1]] + lf];
                }
            }
        }
        byte[] out = new byte[ecLen];
        for (int i = 0; i < ecLen; i++) out[i] = (byte) rem[i];
        return out;
    }

    private static boolean[][] buildMatrix(int ver, int size, byte[] cw, int mask) {
        boolean[][] m = new boolean[size][size];
        boolean[][] func = new boolean[size][size];

        drawFinder(m, func, size, 0, 0);
        drawFinder(m, func, size, size - 7, 0);
        drawFinder(m, func, size, 0, size - 7);

        int ac = ALIGN_C[ver];
        if (ac > 0) drawAlignment(m, func, ac, ac);

        for (int i = 8; i < size - 8; i++) {
            setFunc(m, func, i, 6, (i & 1) == 0);
            setFunc(m, func, 6, i, (i & 1) == 0);
        }
        // Dark module
        setFunc(m, func, 8, 4 * ver + 9, true);

        // Reserve format info cells
        for (int i = 0; i < 9; i++) {
            if (i != 6) { func[8][i] = true; func[i][8] = true; }
        }
        for (int i = size - 8; i < size; i++) {
            func[8][i] = true;
            func[i][8] = true;
        }

        // Place data bits in zigzag
        int bitIdx = 0;
        int totalBits = cw.length * 8;
        int dir = -1;
        for (int right = size - 1; right >= 1; right -= 2) {
            if (right == 6) right = 5;
            for (int step = 0; step < size; step++) {
                int y = (dir == -1) ? (size - 1 - step) : step;
                for (int c = 0; c < 2; c++) {
                    int x = right - c;
                    if (func[y][x]) continue;
                    boolean dark = false;
                    if (bitIdx < totalBits) {
                        dark = ((cw[bitIdx >> 3] >> (7 - (bitIdx & 7))) & 1) != 0;
                        bitIdx++;
                    }
                    if (applyMask(mask, x, y)) dark = !dark;
                    m[y][x] = dark;
                }
            }
            dir = -dir;
        }

        // Format info (EC-L = 01, 3-bit mask)
        int fmt = formatBits(0b01, mask);
        for (int i = 0; i <= 5; i++) m[8][i] = ((fmt >> (14 - i)) & 1) != 0;
        m[8][7] = ((fmt >> 8) & 1) != 0;
        m[8][8] = ((fmt >> 7) & 1) != 0;
        m[7][8] = ((fmt >> 6) & 1) != 0;
        for (int i = 0; i <= 5; i++) m[5 - i][8] = ((fmt >> (5 - i)) & 1) != 0;

        for (int i = 0; i < 8; i++) m[8][size - 1 - i] = ((fmt >> i) & 1) != 0;
        for (int i = 0; i < 7; i++) m[size - 7 + i][8] = ((fmt >> (14 - i)) & 1) != 0;

        return m;
    }

    private static void setFunc(boolean[][] m, boolean[][] func, int x, int y, boolean val) {
        m[y][x] = val;
        func[y][x] = true;
    }

    private static void drawFinder(boolean[][] m, boolean[][] func, int size, int ox, int oy) {
        for (int dy = -1; dy <= 7; dy++) {
            int y = oy + dy;
            if (y < 0 || y >= size) continue;
            for (int dx = -1; dx <= 7; dx++) {
                int x = ox + dx;
                if (x < 0 || x >= size) continue;
                boolean in7 = dx >= 0 && dx <= 6 && dy >= 0 && dy <= 6;
                boolean dark = in7 && (dx == 0 || dx == 6 || dy == 0 || dy == 6
                        || (dx >= 2 && dx <= 4 && dy >= 2 && dy <= 4));
                setFunc(m, func, x, y, dark);
            }
        }
    }

    private static void drawAlignment(boolean[][] m, boolean[][] func, int cx, int cy) {
        for (int dy = -2; dy <= 2; dy++) {
            for (int dx = -2; dx <= 2; dx++) {
                int dist = Math.max(Math.abs(dx), Math.abs(dy));
                setFunc(m, func, cx + dx, cy + dy, dist == 2 || dist == 0);
            }
        }
    }

    private static boolean applyMask(int mask, int x, int y) {
        switch (mask) {
            case 0: return ((x + y) & 1) == 0;
            case 1: return (y & 1) == 0;
            case 2: return (x % 3) == 0;
            case 3: return ((x + y) % 3) == 0;
            case 4: return (((y / 2) + (x / 3)) & 1) == 0;
            case 5: return ((x * y) % 2) + ((x * y) % 3) == 0;
            case 6: return ((((x * y) % 2) + ((x * y) % 3)) & 1) == 0;
            default: return ((((x + y) % 2) + ((x * y) % 3)) & 1) == 0;
        }
    }

    private static int formatBits(int ecBits, int mask) {
        int data = (ecBits << 3) | mask;
        int d = data << 10;
        for (int i = 14; i >= 10; i--) {
            if (((d >> i) & 1) != 0) d ^= (0x537 << (i - 10));
        }
        return ((data << 10) | d) ^ 0x5412;
    }

    private static int penalty(boolean[][] m, int size) {
        int p = 0;
        // Rule 1: runs of >= 5
        for (int y = 0; y < size; y++) {
            int run = 1;
            for (int x = 1; x < size; x++) {
                if (m[y][x] == m[y][x - 1]) {
                    run++;
                } else {
                    if (run >= 5) p += run - 2;
                    run = 1;
                }
            }
            if (run >= 5) p += run - 2;
        }
        for (int x = 0; x < size; x++) {
            int run = 1;
            for (int y = 1; y < size; y++) {
                if (m[y][x] == m[y - 1][x]) {
                    run++;
                } else {
                    if (run >= 5) p += run - 2;
                    run = 1;
                }
            }
            if (run >= 5) p += run - 2;
        }
        // Rule 2: 2x2 blocks
        for (int y = 0; y < size - 1; y++) {
            for (int x = 0; x < size - 1; x++) {
                boolean c = m[y][x];
                if (c == m[y][x + 1] && c == m[y + 1][x] && c == m[y + 1][x + 1]) p += 3;
            }
        }
        // Rule 4: dark ratio balance
        int dark = 0;
        for (int y = 0; y < size; y++)
            for (int x = 0; x < size; x++)
                if (m[y][x]) dark++;
        int pct = dark * 100 / (size * size);
        p += (Math.abs(pct - 50) / 5) * 10;
        return p;
    }
}
