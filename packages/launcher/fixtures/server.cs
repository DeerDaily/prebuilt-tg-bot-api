using System;
using System.Net;
using System.Net.Sockets;
using System.Text;

// Minimal Windows PE fixture compiled with built-in .NET Framework csc.exe (C# 5)
// so Deno Windows tests exercise real spawn, HTTP readiness, and TerminateProcess
// cleanup without requiring a native C++ Bot API build or network downloads.
public static class FixtureServer
{
    public static int Main(string[] args)
    {
        int port = 0;
        IPAddress bindAddress = IPAddress.Loopback;

        for (int i = 0; i < args.Length; i++)
        {
            string arg = args[i];
            if (arg == "--help")
            {
                Console.WriteLine("Telegram Bot API server fixture");
                Console.WriteLine("  --api-id <arg>");
                return 0;
            }
            if (arg == "--exit-early")
            {
                return 23;
            }
            if (arg == "--http-port" && i + 1 < args.Length)
            {
                int.TryParse(args[++i], out port);
            }
            else if (arg == "--http-ip-address" && i + 1 < args.Length)
            {
                IPAddress parsed;
                if (IPAddress.TryParse(args[++i], out parsed))
                {
                    bindAddress = parsed;
                }
            }
        }

        if (port <= 0)
        {
            Console.Error.WriteLine("Missing or invalid --http-port");
            return 1;
        }

        byte[] bodyBytes = Encoding.UTF8.GetBytes("{\"ok\":false,\"error_code\":404}");
        byte[] headerBytes = Encoding.ASCII.GetBytes(
            "HTTP/1.1 404 Not Found\r\n" +
            "Content-Type: application/json\r\n" +
            "Content-Length: " + bodyBytes.Length + "\r\n" +
            "Connection: close\r\n" +
            "\r\n"
        );
        byte[] endMarker = new byte[] { 13, 10, 13, 10 };

        TcpListener listener = new TcpListener(bindAddress, port);
        listener.Start();

        while (true)
        {
            using (TcpClient client = listener.AcceptTcpClient())
            {
                try
                {
                    client.ReceiveTimeout = 2000;
                    client.SendTimeout = 2000;
                    Socket socket = client.Client;

                    // Drain request headers up to \r\n\r\n (max 8 KB) before writing so
                    // closing the socket does not trigger TCP RST on unread bytes.
                    byte[] buffer = new byte[1024];
                    int total = 0;
                    int matched = 0;
                    while (total < 8192 && matched < 4)
                    {
                        int read = socket.Receive(
                            buffer,
                            0,
                            Math.Min(buffer.Length, 8192 - total),
                            SocketFlags.None
                        );
                        if (read <= 0) break;
                        for (int j = 0; j < read; j++)
                        {
                            byte b = buffer[j];
                            if (b == endMarker[matched])
                            {
                                matched++;
                                if (matched == 4) break;
                            }
                            else
                            {
                                matched = (b == 13) ? 1 : 0;
                            }
                        }
                        total += read;
                    }

                    SendAll(socket, headerBytes);
                    SendAll(socket, bodyBytes);
                    try
                    {
                        socket.Shutdown(SocketShutdown.Send);
                    }
                    catch
                    {
                        // Ignore peer-initiated reset during graceful shutdown.
                    }
                }
                catch
                {
                    // Probe timed out or disconnected early; keep serving.
                }
            }
        }
    }

    private static void SendAll(Socket socket, byte[] data)
    {
        int offset = 0;
        while (offset < data.Length)
        {
            int sent = socket.Send(data, offset, data.Length - offset, SocketFlags.None);
            if (sent <= 0) break;
            offset += sent;
        }
    }
}
