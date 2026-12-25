package surf.redline.chat.addons;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URI;
import java.nio.ByteBuffer;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.KeyFactory;
import java.security.MessageDigest;
import java.security.PublicKey;
import java.security.Signature;
import java.security.interfaces.ECPublicKey;
import java.security.spec.X509EncodedKeySpec;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Collections;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/** Проверка подписанных пакетов-дополнений. Только java.*; любое сомнение — отказ. */
public final class AddonVerifier {
    private static final String MANIFEST = "manifest.txt";
    private static final String SIG = "manifest.sig";
    private static final int MAX_MANIFEST = 65536;
    private static final int MAX_SIG = 1024;
    private static final long MAX_FILE = 20L * 1024 * 1024;
    private static final long MAX_TOTAL = 50L * 1024 * 1024;
    private static final int MAX_ENTRIES = 200;
    private static final int MAX_DEPTH = 32;

    private static final Pattern ID = Pattern.compile("[a-z][a-z0-9-]{0,31}");
    private static final Pattern VERSION = Pattern.compile("[1-9][0-9]{0,9}");
    private static final Pattern HOST = Pattern.compile("([a-z0-9-]+\\.)+redline\\.surf");
    private static final Pattern PATH =
            Pattern.compile("[A-Za-z0-9_-][A-Za-z0-9._-]*(/[A-Za-z0-9_-][A-Za-z0-9._-]*)*");
    private static final Pattern SHA = Pattern.compile("[0-9a-f]{64}");

    private AddonVerifier() {}

    public static final class Manifest {
        public final String id;
        public final int version;
        public final String name;
        public final String description;
        public final String start;
        public final List<String> hosts;
        public final List<String> media;
        public final Map<String, String> files;

        Manifest(String id, int version, String name, String description, String start,
                 List<String> hosts, List<String> media, Map<String, String> files) {
            this.id = id;
            this.version = version;
            this.name = name;
            this.description = description;
            this.start = start;
            this.hosts = Collections.unmodifiableList(new ArrayList<>(hosts));
            this.media = Collections.unmodifiableList(new ArrayList<>(media));
            this.files = Collections.unmodifiableMap(new LinkedHashMap<>(files));
        }
    }

    public static PublicKey publicKey(String spkiBase64) {
        try {
            byte[] der = Base64.getDecoder().decode(spkiBase64);
            PublicKey key = KeyFactory.getInstance("EC").generatePublic(new X509EncodedKeySpec(der));
            // допускаем только 256-битную кривую
            if (!(key instanceof ECPublicKey)
                    || ((ECPublicKey) key).getParams().getOrder().bitLength() != 256) {
                throw new SecurityException("key is not P-256");
            }
            return key;
        } catch (SecurityException e) {
            throw e;
        } catch (Exception e) {
            throw new SecurityException("bad public key", e);
        }
    }

    public static Manifest parse(byte[] manifestBytes) {
        if (manifestBytes == null || manifestBytes.length == 0 || manifestBytes.length > MAX_MANIFEST) {
            throw new SecurityException("bad manifest size");
        }
        String text;
        try {
            text = StandardCharsets.UTF_8.newDecoder()
                    .onMalformedInput(CodingErrorAction.REPORT)
                    .onUnmappableCharacter(CodingErrorAction.REPORT)
                    .decode(ByteBuffer.wrap(manifestBytes)).toString();
        } catch (IOException e) {
            throw new SecurityException("manifest is not UTF-8", e);
        }
        if (text.charAt(0) == '\uFEFF') throw new SecurityException("BOM");
        if (!text.endsWith("\n")) throw new SecurityException("no final newline");
        for (int i = 0; i < text.length(); i++) {
            char c = text.charAt(i);
            if (c != '\n' && Character.isISOControl(c)) throw new SecurityException("control character");
        }

        Map<String, String> single = new LinkedHashMap<>();
        List<String> hosts = new ArrayList<>();
        List<String> media = new ArrayList<>();
        Map<String, String> files = new LinkedHashMap<>();

        // пустые строки (в том числе лишний перевод строки в конце) не проходят проверку '='
        for (String line : text.substring(0, text.length() - 1).split("\n", -1)) {
            int eq = line.indexOf('=');
            if (eq <= 0) throw new SecurityException("malformed line");
            String k = line.substring(0, eq);
            String v = line.substring(eq + 1);
            switch (k) {
                case "format":
                case "id":
                case "version":
                case "name":
                case "description":
                case "start":
                    if (single.put(k, v) != null) throw new SecurityException("duplicate key " + k);
                    break;
                case "host":
                    if (!v.equals("redline.surf") && !HOST.matcher(v).matches()) {
                        throw new SecurityException("bad host");
                    }
                    hosts.add(v);
                    if (hosts.size() > 10) throw new SecurityException("too many hosts");
                    break;
                case "media":
                    media.add(v);
                    if (media.size() > 10) throw new SecurityException("too many media");
                    break;
                case "file": {
                    int sp = v.indexOf(' ');
                    if (sp < 0) throw new SecurityException("bad file line");
                    String path = v.substring(0, sp);
                    String sha = v.substring(sp + 1);
                    if (!validPath(path) || path.equals(MANIFEST) || path.equals(SIG)) {
                        throw new SecurityException("bad file path");
                    }
                    if (!SHA.matcher(sha).matches()) throw new SecurityException("bad file hash");
                    if (files.put(path, sha) != null) throw new SecurityException("duplicate file");
                    if (files.size() > 100) throw new SecurityException("too many files");
                    break;
                }
                default:
                    throw new SecurityException("unknown key");
            }
        }

        if (!"1".equals(single.get("format"))) throw new SecurityException("bad format");
        String id = single.get("id");
        if (id == null || !ID.matcher(id).matches()) throw new SecurityException("bad id");
        String ver = single.get("version");
        if (ver == null || !VERSION.matcher(ver).matches() || Long.parseLong(ver) > 1000000000L) {
            throw new SecurityException("bad version");
        }
        String name = single.get("name");
        if (name == null || name.isEmpty() || name.length() > 64) throw new SecurityException("bad name");
        String description = single.containsKey("description") ? single.get("description") : "";
        if (description.length() > 200) throw new SecurityException("description too long");
        if (hosts.isEmpty()) throw new SecurityException("no host");
        String start = single.get("start");
        checkStart(start, hosts);
        for (String m : media) {
            if (!m.startsWith("https://") || !hosts.contains(m.substring("https://".length()))) {
                throw new SecurityException("bad media origin");
            }
        }
        return new Manifest(id, Integer.parseInt(ver), name, description, start, hosts, media, files);
    }

    private static void checkStart(String start, List<String> hosts) {
        if (start == null || !start.startsWith("https://")) throw new SecurityException("bad start");
        URI u;
        try {
            u = new URI(start);
        } catch (Exception e) {
            throw new SecurityException("bad start url", e);
        }
        String host = u.getHost();
        // authority == host: нет ни userinfo, ни порта (даже пустого)
        if (host == null || !hosts.contains(host) || u.getRawUserInfo() != null || u.getPort() != -1
                || !host.equals(u.getRawAuthority())) {
            throw new SecurityException("start host not allowed");
        }
    }

    private static boolean validPath(String path) {
        if (!PATH.matcher(path).matches()) return false;
        for (String seg : path.split("/")) {
            if (seg.equals("..")) return false;
        }
        return true;
    }

    public static Manifest verify(File dir, PublicKey key, Set<String> knownIds) throws SecurityException {
        try {
            if (dir == null || !dir.isDirectory()) throw new SecurityException("not a directory");
            byte[] manifest = readSmall(new File(dir, MANIFEST), MAX_MANIFEST);
            byte[] sigFile = readSmall(new File(dir, SIG), MAX_SIG);

            // подпись проверяется до разбора
            String b64 = new String(sigFile, StandardCharsets.ISO_8859_1);
            if (b64.endsWith("\n")) b64 = b64.substring(0, b64.length() - 1);
            byte[] sig = Base64.getDecoder().decode(b64);
            if (sig.length == 0 || !Base64.getEncoder().encodeToString(sig).equals(b64)) {
                throw new SecurityException("bad base64");
            }
            Signature s = Signature.getInstance("SHA256withECDSA");
            s.initVerify(key);
            s.update(manifest);
            if (!s.verify(sig)) throw new SecurityException("bad signature");

            Manifest m = parse(manifest);
            if (!knownIds.contains(m.id)) throw new SecurityException("unknown id");

            String root = dir.getCanonicalPath() + File.separator;
            for (Map.Entry<String, String> e : m.files.entrySet()) {
                File f = new File(dir, e.getKey());
                if (!f.getCanonicalPath().startsWith(root)) throw new SecurityException("path escapes dir");
                if (!f.isFile()) throw new SecurityException("missing file " + e.getKey());
                if (f.length() > MAX_FILE) throw new SecurityException("file too large");
                if (!MessageDigest.isEqual(digest(f), unhex(e.getValue()))) {
                    throw new SecurityException("hash mismatch " + e.getKey());
                }
            }
            walk(dir, "", m.files.keySet(), 0);
            return m;
        } catch (SecurityException e) {
            throw e;
        } catch (Exception e) {
            throw new SecurityException("verification failed: " + e.getClass().getSimpleName(), e);
        }
    }

    // в каталоге не должно быть ничего сверх манифеста
    private static void walk(File dir, String prefix, Set<String> listed, int depth) throws IOException {
        if (depth > MAX_DEPTH) throw new SecurityException("too deep");
        File[] children = dir.listFiles();
        if (children == null) throw new SecurityException("cannot list directory");
        for (File c : children) {
            String rel = prefix + c.getName();
            if (Files.isSymbolicLink(c.toPath())) throw new SecurityException("symlink " + rel);
            if (c.isDirectory()) {
                walk(c, rel + "/", listed, depth + 1);
            } else if (!c.isFile()) {
                throw new SecurityException("not a regular file " + rel);
            } else if (!rel.equals(MANIFEST) && !rel.equals(SIG) && !listed.contains(rel)) {
                throw new SecurityException("unlisted file " + rel);
            }
        }
    }

    private static byte[] readSmall(File f, int max) throws IOException {
        if (Files.isSymbolicLink(f.toPath()) || !f.isFile()) {
            throw new SecurityException("missing " + f.getName());
        }
        try (InputStream in = new FileInputStream(f)) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            int n;
            while ((n = in.read(buf)) != -1) {
                out.write(buf, 0, n);
                if (out.size() > max) throw new SecurityException(f.getName() + " too large");
            }
            return out.toByteArray();
        }
    }

    public static void unzip(InputStream zip, File destDir) throws IOException, SecurityException {
        if (Files.isSymbolicLink(destDir.toPath())) throw new SecurityException("destination is a symlink");
        if (destDir.exists()) {
            String[] list = destDir.list();
            if (list == null || list.length != 0) throw new SecurityException("destination not empty");
        }
        if (!destDir.mkdirs() && !destDir.isDirectory()) throw new IOException("cannot create destination");
        String root = destDir.getCanonicalPath() + File.separator;
        Set<String> seen = new HashSet<>();
        int entries = 0;
        long total = 0;
        byte[] buf = new byte[8192];
        try (ZipInputStream in = new ZipInputStream(zip)) {
            ZipEntry e;
            while ((e = in.getNextEntry()) != null) {
                if (++entries > MAX_ENTRIES) throw new SecurityException("too many entries");
                String name = e.getName();
                if (name.indexOf('\\') >= 0 || name.startsWith("/") || name.indexOf(':') >= 0) {
                    throw new SecurityException("bad entry name");
                }
                for (String seg : name.split("/", -1)) {
                    if (seg.equals("..")) throw new SecurityException("bad entry name");
                }
                boolean isDir = name.endsWith("/");
                if (!isDir && !validPath(name)) throw new SecurityException("bad entry name");
                if (!seen.add(name)) throw new SecurityException("duplicate entry");

                File out = null;
                if (!isDir) {
                    out = new File(destDir, name);
                    if (!out.getCanonicalPath().startsWith(root)) {
                        throw new SecurityException("entry escapes destination");
                    }
                    File parent = out.getParentFile();
                    if (!parent.isDirectory() && !parent.mkdirs()) {
                        throw new SecurityException("cannot create directory");
                    }
                    // совпадение имён без учёта регистра и т.п.
                    if (out.exists()) throw new SecurityException("duplicate file");
                }
                // считаем реально распакованные байты, не заголовки; каталоги тоже в лимитах
                long size = 0;
                try (OutputStream os = out == null ? null : new FileOutputStream(out)) {
                    int n;
                    while ((n = in.read(buf)) != -1) {
                        size += n;
                        total += n;
                        if (size > MAX_FILE || total > MAX_TOTAL) throw new SecurityException("too large");
                        if (os != null) os.write(buf, 0, n);
                    }
                }
            }
        } catch (IllegalArgumentException ex) {
            throw new SecurityException("bad zip", ex);
        }
    }

    public static String sha256Hex(File f) {
        try {
            StringBuilder sb = new StringBuilder(64);
            for (byte b : digest(f)) {
                sb.append(Character.forDigit((b >> 4) & 15, 16)).append(Character.forDigit(b & 15, 16));
            }
            return sb.toString();
        } catch (Exception e) {
            throw new SecurityException("cannot hash file", e);
        }
    }

    private static byte[] digest(File f) throws Exception {
        MessageDigest md = MessageDigest.getInstance("SHA-256");
        try (InputStream in = new FileInputStream(f)) {
            byte[] buf = new byte[8192];
            long total = 0;
            int n;
            while ((n = in.read(buf)) != -1) {
                total += n;
                if (total > MAX_FILE) throw new SecurityException("file too large");
                md.update(buf, 0, n);
            }
        }
        return md.digest();
    }

    private static byte[] unhex(String hex) {
        byte[] out = new byte[hex.length() / 2];
        for (int i = 0; i < out.length; i++) {
            out[i] = (byte) Integer.parseInt(hex.substring(2 * i, 2 * i + 2), 16);
        }
        return out;
    }
}
