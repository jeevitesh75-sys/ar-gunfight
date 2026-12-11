package com.jeevitesh.argunfight;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.java_websocket.WebSocket;
import org.java_websocket.handshake.ClientHandshake;
import org.java_websocket.server.WebSocketServer;

import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.NetworkInterface;
import java.util.Collections;
import java.util.List;

@CapacitorPlugin(name = "LocalServer")
public class LocalServerPlugin extends Plugin {
    private WebSocketServer server;

    @PluginMethod
    public void startServer(PluginCall call) {
        int port = call.getInt("port", 8765);
        try {
            if (server != null) {
                try { server.stop(); } catch (Exception ignored) {}
            }
            server = new WebSocketServer(new InetSocketAddress("0.0.0.0", port)) {
                @Override
                public void onOpen(WebSocket conn, ClientHandshake handshake) {}

                @Override
                public void onClose(WebSocket conn, int code, String reason, boolean remote) {}

                @Override
                public void onMessage(WebSocket conn, String message) {
                    for (WebSocket client : getConnections()) {
                        if (client != conn && client.isOpen()) {
                            client.send(message);
                        }
                    }
                }

                @Override
                public void onError(WebSocket conn, Exception ex) {
                    if (conn == null) {
                        call.reject("Server error: " + ex.getMessage());
                    }
                }

                @Override
                public void onStart() {
                    JSObject ret = new JSObject();
                    ret.put("ip", getLocalIpAddress());
                    call.resolve(ret);
                }
            };
            server.setReuseAddr(true);
            server.start();
        } catch (Exception e) {
            call.reject("Failed to start LAN server: " + e.getMessage());
        }
    }

    private String getLocalIpAddress() {
        String fallbackIp = null;
        try {
            List<NetworkInterface> interfaces = Collections.list(NetworkInterface.getNetworkInterfaces());
            // Pass 1: Strictly prefer Hotspot / Wi-Fi interfaces (wlan, ap, swlan)
            for (NetworkInterface intf : interfaces) {
                if (!intf.isUp() || intf.isLoopback()) continue;
                String name = intf.getName().toLowerCase();
                if (name.contains("rmnet") || name.contains("ccmni") || name.contains("pdp")) continue;

                for (InetAddress addr : Collections.list(intf.getInetAddresses())) {
                    if (!addr.isLoopbackAddress() && addr instanceof Inet4Address) {
                        String ip = addr.getHostAddress();
                        if (ip != null && (name.contains("wlan") || name.contains("ap") || name.contains("swlan"))) {
                            return ip;
                        }
                        if (ip != null && ip.startsWith("192.168.")) {
                            fallbackIp = ip;
                        }
                    }
                }
            }
        } catch (Exception ignored) {}
        return fallbackIp != null ? fallbackIp : "192.168.43.1";
    }
}
