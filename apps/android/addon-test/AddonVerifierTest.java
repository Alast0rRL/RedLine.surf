import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.PrivateKey;
import java.security.Signature;
import java.security.spec.ECGenParameterSpec;
import java.util.Arrays;
import java.util.Base64;
import java.util.Collections;
import java.util.Set;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;

import surf.redline.chat.addons.AddonVerifier;

/** Тесты AddonVerifier без JUnit. */
public class AddonVerifierTest {
    static final Set<String> KNOWN = Collections.singleton("home");
    static final byte[] ICON = "<svg xmlns=\"http://www.w3.org/2000/svg\"/>".getBytes(StandardCharsets.UTF_8);
    static File tmp;
    static KeyPair keys;
    static KeyPair other;
    static int failed;
    static int counter;

    interface Case { void run() throws Exception; }

    public static void main(String[] args) throws Exception {
        tmp = Files.createTempDirectory("addon-test").toFile();
        KeyPairGenerator g = KeyPairGenerator.getInstance("EC");
        g.initialize(new ECGenParameterSpec("secp256r1"));
        keys = g.generateKeyPair();
        other = g.generateKeyPair();
        try {
            check("a valid package verifies", () -> {
                AddonVerifier.Manifest m = verify(pkg(keys.getPrivate(), "home.redline.surf"));
                expect(m.id.equals("home") && m.version == 1 && m.name.equals("Test"));
                expect(m.description.isEmpty() && m.start.equals("https://home.redline.surf/"));
                expect(m.hosts.equals(Arrays.asList("home.redline.surf")));
                expect(m.media.equals(Arrays.asList("https://home.redline.surf")));
                expect(m.files.size() == 1 && m.files.containsKey("icon.svg"));
            });
            check("b modified payload rejected", () -> {
                File d = pkg(keys.getPrivate(), "home.redline.surf");
                write(new File(d, "icon.svg"), "<svg/>".getBytes(StandardCharsets.UTF_8));
                rejected(() -> verify(d));
            });
            check("c unlisted file rejected", () -> {
                File d = pkg(keys.getPrivate(), "home.redline.surf");
                write(new File(d, "extra.js"), new byte[] {1});
                rejected(() -> verify(d));
            });
            check("d modified manifest rejected", () -> {
                File d = pkg(keys.getPrivate(), "home.redline.surf");
                File f = new File(d, "manifest.txt");
                String s = new String(Files.readAllBytes(f.toPath()), StandardCharsets.UTF_8);
                write(f, s.replace("version=1\n", "version=2\n").getBytes(StandardCharsets.UTF_8));
                rejected(() -> verify(d));
            });
            check("e other key rejected", () -> {
                File d = pkg(other.getPrivate(), "home.redline.surf");
                rejected(() -> verify(d));
            });
            check("f unknown id rejected", () -> {
                File d = pkg(keys.getPrivate(), "home.redline.surf");
                rejected(() -> AddonVerifier.verify(d, keys.getPublic(), Collections.singleton("chat")));
            });
            check("g host=evil.com rejected", () -> {
                File d = pkg(keys.getPrivate(), "evil.com");
                rejected(() -> verify(d));
            });
            check("h zip entry ../evil.txt rejected", () -> zipSlip("../evil.txt"));
            check("i zip entry a/../../evil.txt rejected", () -> zipSlip("a/../../evil.txt"));
            check("j zipped valid package unzips and verifies", () -> {
                File d = pkg(keys.getPrivate(), "home.redline.surf");
                ByteArrayOutputStream bytes = new ByteArrayOutputStream();
                try (ZipOutputStream z = new ZipOutputStream(bytes)) {
                    for (String n : new String[] {"manifest.txt", "manifest.sig", "icon.svg"}) {
                        z.putNextEntry(new ZipEntry(n));
                        z.write(Files.readAllBytes(new File(d, n).toPath()));
                        z.closeEntry();
                    }
                }
                File out = next();
                AddonVerifier.unzip(new ByteArrayInputStream(bytes.toByteArray()), out);
                expect(verify(out).id.equals("home"));
            });
            if (args.length > 0) {
                check("k real zip verifies", () -> {
                    expect(args.length == 3);
                    File out = next();
                    try (InputStream in = new FileInputStream(args[0])) {
                        AddonVerifier.unzip(in, out);
                    }
                    AddonVerifier.Manifest m = AddonVerifier.verify(
                            out, AddonVerifier.publicKey(args[1]), Collections.singleton(args[2]));
                    System.out.println("  id=" + m.id + " version=" + m.version);
                });
            }
        } finally {
            delete(tmp);
        }
        System.exit(failed == 0 ? 0 : 1);
    }

    static void check(String name, Case c) {
        try {
            c.run();
            System.out.println("PASS " + name);
        } catch (Throwable t) {
            failed++;
            System.out.println("FAIL " + name + ": " + t);
        }
    }

    static void expect(boolean ok) {
        if (!ok) throw new AssertionError("expectation failed");
    }

    static void rejected(Case c) throws Exception {
        try {
            c.run();
        } catch (SecurityException e) {
            return;
        }
        throw new AssertionError("was accepted");
    }

    static void zipSlip(String entry) throws Exception {
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        try (ZipOutputStream z = new ZipOutputStream(bytes)) {
            z.putNextEntry(new ZipEntry(entry));
            z.write(1);
            z.closeEntry();
        }
        File box = next();
        expect(box.mkdir());
        File dest = new File(box, "dest");
        rejected(() -> AddonVerifier.unzip(new ByteArrayInputStream(bytes.toByteArray()), dest));
        expect(!new File(box, "evil.txt").exists() && !new File(tmp, "evil.txt").exists());
    }

    static AddonVerifier.Manifest verify(File dir) {
        return AddonVerifier.verify(dir, keys.getPublic(), KNOWN);
    }

    static File next() {
        return new File(tmp, "d" + (++counter));
    }

    static File pkg(PrivateKey key, String host) throws Exception {
        File d = next();
        expect(d.mkdir());
        write(new File(d, "icon.svg"), ICON);
        String text = "format=1\nid=home\nversion=1\nname=Test\nstart=https://" + host + "/\nhost=" + host
                + "\nmedia=https://" + host + "\nfile=icon.svg "
                + AddonVerifier.sha256Hex(new File(d, "icon.svg")) + "\n";
        byte[] manifest = text.getBytes(StandardCharsets.UTF_8);
        write(new File(d, "manifest.txt"), manifest);
        Signature s = Signature.getInstance("SHA256withECDSA");
        s.initSign(key);
        s.update(manifest);
        write(new File(d, "manifest.sig"),
                (Base64.getEncoder().encodeToString(s.sign()) + "\n").getBytes(StandardCharsets.US_ASCII));
        return d;
    }

    static void write(File f, byte[] data) throws IOException {
        Files.write(f.toPath(), data);
    }

    static void delete(File f) {
        File[] children = f.listFiles();
        if (children != null) {
            for (File c : children) delete(c);
        }
        f.delete();
    }
}
