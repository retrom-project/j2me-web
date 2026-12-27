package org.j2me.web;

import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.io.File;
import java.io.FileInputStream;

import org.mini.apploader.AppLoader;
import org.mini.apploader.GApplication;
import org.mini.glfw.Glfw;
import org.mini.gui.callback.GCallBack;

public final class WebLauncher {
    private static final String APP_NAME = "freej2meonminijvm.jar";
    private static final String APP_PATH = "/lib/freej2meonminijvm.jar";

    private WebLauncher() {
    }

    public static void main(String[] args) {
        GCallBack callback = GCallBack.getInstance();
        int[] windowSize = resolveWindowSize();
        callback.init(windowSize[0], windowSize[1]);
        System.out.println("[j2me-web] GLFW_READY");

        if (!AppLoader.addApp(APP_NAME, APP_PATH)) {
            throw new RuntimeException("Unable to install " + APP_PATH);
        }

        Thread appLoader = new Thread(new Runnable() {
            public void run() {
                try {
                    System.out.println("[j2me-web] APP_LOADER_STARTING");
                    GApplication app = AppLoader.runApp(APP_NAME);
                    if (app == null) {
                        throw new RuntimeException("Unable to start " + APP_NAME);
                    }
                    startHostBridge(app);
                } catch (Throwable error) {
                    System.out.println("[j2me-web] HOST_BRIDGE_FAILED " + error);
                }
            }
        }, "j2me-web-app-loader");
        appLoader.setDaemon(true);
        appLoader.start();
        System.out.println("[j2me-web] GLFW_LOOP_STARTING");
        Glfw.executeMainLoop();
    }

    private static void startHostBridge(final GApplication app) {
        Thread bridge = new Thread(new Runnable() {
            public void run() {
                try {
                    System.out.println("[j2me-web] HOST_BRIDGE_STARTING");
                    // AppLoader returns before the GUI invokes onInit. Observe
                    // the GUI application's public lifecycle before resolving its
                    // classes, so the bridge cannot steal their initialization.
                    while (app.getState() != GApplication.AppState.STATE_RUNNING) {
                        if (app.getState() == GApplication.AppState.STATE_CLOSED) {
                            throw new IllegalStateException("APP_CLOSED_DURING_STARTUP");
                        }
                        Thread.sleep(10L);
                    }
                    ClassLoader loader = app.getClass().getClassLoader();
                    Class<?> platformClass = Class.forName("org.recompile.mobile.MobilePlatform", true, loader);
                    Field terminated = platformClass.getField("appTerminated");
                    Field firstFrame = platformClass.getField("firstFramePresented");
                    Field inputQueue = platformClass.getField("inputQueueReady");
                    Class<?> mobileClass = Class.forName("org.recompile.mobile.Mobile", true, loader);
                    Object platform = mobileClass.getMethod("getPlatform").invoke(null);
                    Object midletLoader = platformClass.getField("loader").get(platform);
                    Method choicesMethod = midletLoader.getClass().getMethod("getStartupChoices");
                    Method selectMethod = midletLoader.getClass().getMethod("selectMidlet", int.class);
                    boolean choicesPublished = false;
                    File choiceFile = new File("/appdata/freej2meonminijvm.jar/j2me-web-startup-choice");
                    while (!firstFrame.getBoolean(null) || !inputQueue.getBoolean(null)) {
                        String[] choices = (String[]) choicesMethod.invoke(midletLoader);
                        if (choices.length > 0 && !choicesPublished) {
                            StringBuilder message = new StringBuilder("[j2me-web] HOST_STARTUP_CHOICES ");
                            for (int i = 0; i < choices.length; i += 2) {
                                if (i > 0) message.append(',');
                                message.append(choices[i]).append('=');
                                byte[] label = choices[i + 1].getBytes("UTF-8");
                                for (byte value : label) {
                                    message.append("0123456789abcdef".charAt((value & 255) >> 4));
                                    message.append("0123456789abcdef".charAt(value & 15));
                                }
                            }
                            System.out.println(message.toString());
                            choicesPublished = true;
                        }
                        if (choicesPublished && choices.length > 0 && choiceFile.isFile()) {
                            FileInputStream input = new FileInputStream(choiceFile);
                            byte[] bytes = new byte[16];
                            int length;
                            try { length = input.read(bytes); } finally { input.close(); }
                            choiceFile.delete();
                            if (length > 0) {
                                String raw = new String(bytes, 0, length, "UTF-8").trim();
                                if (raw.length() > 0) {
                                    selectMethod.invoke(midletLoader, Integer.parseInt(raw));
                                }
                            }
                        }
                        if (terminated.getBoolean(null)) {
                            System.out.println("[j2me-web] MIDLET_EXIT_REQUESTED");
                            return;
                        }
                        Thread.sleep(10L);
                    }
                    System.out.println("[j2me-web] HOST_BRIDGE_READY");
                    if (terminated.getBoolean(null)) {
                        System.out.println("[j2me-web] MIDLET_EXIT_REQUESTED");
                    }
                    // MobilePlatform.drawAppTerminated() emits MIDLET_EXIT_REQUESTED
                    // directly on exit, so this startup bridge thread can now exit
                    // and return its Emscripten pthread slot to the pool.
                } catch (Throwable error) {
                    System.out.println("[j2me-web] HOST_BRIDGE_FAILED " + error);
                }
            }
        }, "j2me-web-host-bridge");
        bridge.setDaemon(true);
        bridge.start();
    }

    private static int[] resolveWindowSize() {
        int lcdW = 240;
        int lcdH = 320;
        int rotation = 0;
        File profile = new File("/appdata/freej2meonminijvm.jar/j2me-web-profile.properties");
        if (profile.isFile()) {
            FileInputStream input = null;
            try {
                input = new FileInputStream(profile);
                byte[] buf = new byte[4096];
                int n = input.read(buf);
                if (n > 0) {
                    String text = new String(buf, 0, n, "UTF-8");
                    String[] lines = text.split("\n");
                    for (int i = 0; i < lines.length; i++) {
                        String line = lines[i].trim();
                        int eq = line.indexOf('=');
                        if (eq <= 0) continue;
                        String k = line.substring(0, eq).trim();
                        String v = line.substring(eq + 1).trim();
                        if ("width".equals(k)) lcdW = parseDimension(v, lcdW);
                        else if ("height".equals(k)) lcdH = parseDimension(v, lcdH);
                        else if ("rotation".equals(k)) rotation = parseDimension(v, 0);
                    }
                }
            } catch (Throwable ignored) {
            } finally {
                if (input != null) {
                    try { input.close(); } catch (Throwable ignored) { }
                }
            }
        }
        int effW = (rotation == 90 || rotation == 270) ? lcdH : lcdW;
        int effH = (rotation == 90 || rotation == 270) ? lcdW : lcdH;
        return new int[] { Math.max(960, effW + 64), Math.max(540, effH + 96) };
    }

    private static int parseDimension(String value, int fallback) {
        try {
            int parsed = Integer.parseInt(value);
            return parsed > 0 && parsed <= 4096 ? parsed : fallback;
        } catch (Throwable ignored) {
            return fallback;
        }
    }
}
