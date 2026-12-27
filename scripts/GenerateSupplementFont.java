import java.awt.Color;
import java.awt.Font;
import java.awt.FontMetrics;
import java.awt.Graphics2D;
import java.awt.RenderingHints;
import java.awt.image.BufferedImage;
import java.io.BufferedOutputStream;
import java.io.BufferedReader;
import java.io.DataOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.util.BitSet;

/**
 * Deterministic build-time generator for 1-bit bitmap font packs rasterized from
 * the pinned SIL OFL-1.1 Noto CJK font in miniJVM:
 *   - 3-arg mode: <12txt.fnt> <font.ttf> <out.bin>
 *       Produces J2F1 12x12 supplemental pack (/12txt_ext.bin) for glyphs absent
 *       from 12txt.fnt.
 *   - --standalone mode: --standalone <glyphSize> <baseline> <ascent> <descent> <fontSize> <font.ttf> <out.bin>
 *       Produces J2F2 standalone pack (e.g. /16txt.bin) covering ASCII + BMP CJK/Kana/Latin
 *       with self-describing header metrics for larger J2ME Font.SIZE_MEDIUM / SIZE_LARGE sizes.
 */
public final class GenerateSupplementFont {
    private static final int GLYPH_SIZE = 12;
    private static final int[][] STANDALONE_ASCII = {
        {0x0020, 0x007E}, // Printable ASCII
    };
    private static final int[][] RANGES = {
        {0x00A0, 0x024F}, // Latin-1 Supplement + Latin Extended-A/B
        {0x0370, 0x04FF}, // Greek & Cyrillic
        {0x2000, 0x26FF}, // Punctuation, Arrows, Math, Box Drawing, Symbols
        {0x3000, 0x33FF}, // CJK Punctuation, Kana, Bopomofo, Compatibility
        {0x4E00, 0x9FFF}, // CJK Unified Ideographs (Traditional & Simplified Chinese, Kanji)
        {0xF900, 0xFAFF}, // CJK Compatibility Ideographs
        {0xFE30, 0xFE6F}, // CJK Compatibility Forms
        {0xFF00, 0xFFEF}, // Halfwidth & Fullwidth Forms
    };

    private static boolean isFullWidthCjk(int cp) {
        return (cp >= 0x3000 && cp <= 0x9FFF)
                || (cp >= 0xF900 && cp <= 0xFAFF)
                || (cp >= 0xFE30 && cp <= 0xFE6F)
                || (cp >= 0xFF01 && cp <= 0xFF60);
    }

    public static void main(String[] args) throws Exception {
        if (args.length == 8 && "--standalone".equals(args[0])) {
            int glyphSize = Integer.parseInt(args[1]);
            int baseline = Integer.parseInt(args[2]);
            int ascent = Integer.parseInt(args[3]);
            int descent = Integer.parseInt(args[4]);
            float fontSize = Float.parseFloat(args[5]);
            generateStandalone(glyphSize, baseline, ascent, descent, fontSize, new File(args[6]), new File(args[7]));
            return;
        }
        if (args.length != 3) {
            throw new IllegalArgumentException(
                    "Usage: GenerateSupplementFont <12txt.fnt> <font.ttf> <out.bin> | "
                    + "--standalone <glyphSize> <baseline> <ascent> <descent> <fontSize> <font.ttf> <out.bin>");
        }
        File fntFile = new File(args[0]);
        File ttfFile = new File(args[1]);
        File outFile = new File(args[2]);

        BitSet existing = new BitSet(65536);
        try (BufferedReader br = new BufferedReader(
                new InputStreamReader(new FileInputStream(fntFile), StandardCharsets.UTF_8))) {
            String line;
            while ((line = br.readLine()) != null) {
                if (line.startsWith("id=")) {
                    int space = line.indexOf(' ');
                    if (space > 3) {
                        int id = Integer.parseInt(line.substring(3, space));
                        if (id >= 0 && id < 65536) existing.set(id);
                    }
                }
            }
        }

        Font base = Font.createFont(Font.TRUETYPE_FONT, ttfFile);
        Font font = base.deriveFont(Font.PLAIN, 12.0f);
        BufferedImage img = new BufferedImage(GLYPH_SIZE, GLYPH_SIZE, BufferedImage.TYPE_BYTE_GRAY);
        Graphics2D g = img.createGraphics();
        g.setFont(font);
        g.setRenderingHint(RenderingHints.KEY_TEXT_ANTIALIASING, RenderingHints.VALUE_TEXT_ANTIALIAS_OFF);
        FontMetrics fm = g.getFontMetrics();

        int maxGlyphs = 0;
        for (int[] range : RANGES) maxGlyphs += (range[1] - range[0] + 1);
        int[] codepoints = new int[maxGlyphs];
        byte[] advances = new byte[maxGlyphs];
        byte[] bitmaps = new byte[maxGlyphs * 24];
        int count = 0;

        for (int[] range : RANGES) {
            for (int cp = range[0]; cp <= range[1]; cp++) {
                if (existing.get(cp)) continue;
                char ch = (char) cp;
                if (!font.canDisplay(ch)) continue;

                g.setColor(Color.BLACK);
                g.fillRect(0, 0, GLYPH_SIZE, GLYPH_SIZE);
                g.setColor(Color.WHITE);
                g.drawString(String.valueOf(ch), 0, 10);

                boolean anyPixel = false;
                int bmpOff = count * 24;
                for (int y = 0; y < GLYPH_SIZE; y++) {
                    int rowBits = 0;
                    for (int x = 0; x < GLYPH_SIZE; x++) {
                        int luma = img.getRGB(x, y) & 0xFF;
                        if (luma >= 128) {
                            rowBits |= (0x8000 >>> x);
                            anyPixel = true;
                        }
                    }
                    bitmaps[bmpOff + (y << 1)] = (byte) ((rowBits >>> 8) & 0xFF);
                    bitmaps[bmpOff + (y << 1) + 1] = (byte) (rowBits & 0xFF);
                }

                if (!anyPixel && cp != 0x00A0 && cp != 0x3000) continue;

                int adv = isFullWidthCjk(cp) ? 12 : fm.charWidth(ch);
                if (adv < 4) adv = 4;
                if (adv > 12) adv = 12;

                codepoints[count] = cp;
                advances[count] = (byte) adv;
                count++;
            }
        }
        g.dispose();

        try (DataOutputStream out = new DataOutputStream(new BufferedOutputStream(new FileOutputStream(outFile)))) {
            out.writeByte('J');
            out.writeByte('2');
            out.writeByte('F');
            out.writeByte('1');
            out.writeInt(count);
            for (int i = 0; i < count; i++) {
                out.writeShort(codepoints[i]);
                out.writeByte(advances[i]);
                out.writeByte(0);
            }
            out.write(bitmaps, 0, count * 24);
        }
        System.out.println("Generated " + outFile.getName() + ": " + count + " supplemental glyphs ("
                + (8 + count * 28) + " bytes)");
    }

    private static void generateStandalone(int glyphSize, int baseline, int ascent, int descent,
                                           float fontSize, File ttfFile, File outFile) throws Exception {
        if (glyphSize <= 0 || glyphSize > 16) {
            throw new IllegalArgumentException("glyphSize must be in 1..16: " + glyphSize);
        }
        int yOffset = ascent - baseline;
        if (yOffset < 0 || yOffset > 127) {
            throw new IllegalArgumentException("ascent - baseline must be in 0..127: " + yOffset);
        }
        int glyphBytes = glyphSize * 2;
        int[][] allRanges = new int[STANDALONE_ASCII.length + RANGES.length][];
        System.arraycopy(STANDALONE_ASCII, 0, allRanges, 0, STANDALONE_ASCII.length);
        System.arraycopy(RANGES, 0, allRanges, STANDALONE_ASCII.length, RANGES.length);

        Font base = Font.createFont(Font.TRUETYPE_FONT, ttfFile);
        Font font = base.deriveFont(Font.PLAIN, fontSize);
        BufferedImage img = new BufferedImage(glyphSize, glyphSize, BufferedImage.TYPE_BYTE_GRAY);
        Graphics2D g = img.createGraphics();
        g.setFont(font);
        g.setRenderingHint(RenderingHints.KEY_TEXT_ANTIALIASING, RenderingHints.VALUE_TEXT_ANTIALIAS_OFF);
        FontMetrics fm = g.getFontMetrics();

        int maxGlyphs = 0;
        for (int[] range : allRanges) maxGlyphs += (range[1] - range[0] + 1);
        int[] codepoints = new int[maxGlyphs];
        byte[] advances = new byte[maxGlyphs];
        byte[] bitmaps = new byte[maxGlyphs * glyphBytes];
        int count = 0;
        int fullWidthAdv = Math.max(1, Math.min(glyphSize, Math.round(fontSize)));
        int[] rows = new int[glyphSize];

        for (int[] range : allRanges) {
            for (int cp = range[0]; cp <= range[1]; cp++) {
                char ch = (char) cp;
                if (!font.canDisplay(ch)) continue;

                g.setColor(Color.BLACK);
                g.fillRect(0, 0, glyphSize, glyphSize);
                g.setColor(Color.WHITE);
                g.drawString(String.valueOf(ch), 0, baseline);

                int adv;
                if (cp == 0x0020 || cp == 0x00A0) {
                    adv = Math.max(4, Math.min(8, fm.charWidth(' ')));
                } else if (isFullWidthCjk(cp)) {
                    adv = fullWidthAdv;
                } else {
                    adv = fm.charWidth(ch);
                    if (adv < 4) adv = 4;
                    if (adv > glyphSize) adv = glyphSize;
                }

                boolean anyPixel = false;
                int minX = glyphSize;
                int maxX = -1;
                for (int y = 0; y < glyphSize; y++) {
                    int rowBits = 0;
                    for (int x = 0; x < glyphSize; x++) {
                        int luma = img.getRGB(x, y) & 0xFF;
                        if (luma >= 128) {
                            rowBits |= (0x8000 >>> x);
                            anyPixel = true;
                            if (x < minX) minX = x;
                            if (x > maxX) maxX = x;
                        }
                    }
                    rows[y] = rowBits;
                }

                if (!anyPixel && cp != 0x0020 && cp != 0x00A0 && cp != 0x3000) continue;

                // Normalize full-width CJK horizontal left bearing: when ink touches
                // x=0 and there is slack before the advance edge, shift right +1px so
                // glyphs like '好' do not fuse into left button/box borders.
                if (anyPixel && isFullWidthCjk(cp) && minX == 0 && maxX < adv - 1) {
                    for (int y = 0; y < glyphSize; y++) {
                        rows[y] = (rows[y] >>> 1) & 0xFFFF;
                    }
                }

                int bmpOff = count * glyphBytes;
                for (int y = 0; y < glyphSize; y++) {
                    bitmaps[bmpOff + (y << 1)] = (byte) ((rows[y] >>> 8) & 0xFF);
                    bitmaps[bmpOff + (y << 1) + 1] = (byte) (rows[y] & 0xFF);
                }

                codepoints[count] = cp;
                advances[count] = (byte) adv;
                count++;
            }
        }
        g.dispose();

        try (DataOutputStream out = new DataOutputStream(new BufferedOutputStream(new FileOutputStream(outFile)))) {
            out.writeByte('J');
            out.writeByte('2');
            out.writeByte('F');
            out.writeByte('2');
            out.writeInt(count);
            out.writeByte(glyphSize);
            out.writeByte(ascent);
            out.writeByte(descent);
            out.writeByte(yOffset);
            for (int i = 0; i < count; i++) {
                out.writeShort(codepoints[i]);
                out.writeByte(advances[i]);
                out.writeByte(0);
            }
            out.write(bitmaps, 0, count * glyphBytes);
        }
        System.out.println("Generated " + outFile.getName() + ": " + count + " standalone " + glyphSize + "px glyphs ("
                + (12 + count * (4 + glyphBytes)) + " bytes, yOffset=" + yOffset + ")");
    }
}
