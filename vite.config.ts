import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { VitePWA } from "vite-plugin-pwa";
import { defineConfig, loadEnv, type Plugin } from "vite";
import path from "node:path";
import chatHandler from "./netlify/functions/chat";

const localChatFunction = (): Plugin => ({
  name: "local-chat-function",
  configureServer(server) {
    server.middlewares.use(async (req, res, next) => {
      const requestPath = req.url?.split("?")[0];
      if (requestPath !== "/.netlify/functions/chat") {
        next();
        return;
      }

      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }

      const abortController = new AbortController();
      res.on("close", () => {
        if (!res.writableEnded) abortController.abort();
      });

      const request = new Request(`http://localhost${req.url || "/.netlify/functions/chat"}`, {
        method: req.method || "GET",
        headers: { "Content-Type": "application/json" },
        body: req.method === "GET" || req.method === "HEAD" ? undefined : Buffer.concat(chunks),
        signal: abortController.signal,
      });

      const result = await chatHandler(request);
      res.statusCode = result.status;
      result.headers.forEach((value, key) => {
        res.setHeader(key, value);
      });

      if (!result.body) {
        res.end();
        return;
      }

      const reader = result.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          res.write(Buffer.from(value));
        }
      } finally {
        res.end();
      }
    });
  },
});

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  for (const [key, value] of Object.entries(env)) {
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }

  return {
    plugins: [
      react(),
      tailwindcss(),
      localChatFunction(),
      VitePWA({
        registerType: "autoUpdate",
        includeAssets: [
          "favicon.svg",
          "blaze_dark_icon_152x152.png",
          "blaze_dark_icon_180x180.png",
          "blaze_dark_icon_192x192.png",
          "blaze_dark_icon_512x512.png",
          "blaze_dark_icon_1024x1024.png",
        ],
        manifest: {
          id: "/",
          name: "Blaze",
          short_name: "Blaze",
          description: "Blaze nutrition intelligence app",
          theme_color: "#0d1117",
          background_color: "#0d1117",
          display: "standalone",
          start_url: "/",
          scope: "/",
          icons: [
            {
              src: "/blaze_dark_icon_192x192.png",
              sizes: "192x192",
              type: "image/png",
              purpose: "any",
            },
            {
              src: "/blaze_dark_icon_512x512.png",
              sizes: "512x512",
              type: "image/png",
              purpose: "any maskable",
            },
          ],
        },
        workbox: {
          globPatterns: ["**/*.{js,css,html,svg,png,webp,json}"],
          runtimeCaching: [
            {
              urlPattern: ({ request }) => request.destination === "document",
              handler: "NetworkFirst",
              options: {
                cacheName: "pages-cache",
              },
            },
          ],
        },
      }),
    ],
    resolve: {
      alias: {
        "@": path.resolve(__dirname, "./src"),
        "@/app": path.resolve(__dirname, "./src/app"),
        "@/features": path.resolve(__dirname, "./src/features"),
        "@/shared": path.resolve(__dirname, "./src/shared"),
      },
    },
    server: {
      port: 3000,
      open: true,
      allowedHosts: true,
    },
    build: {
      outDir: "dist",
      minify: "terser",
      sourcemap: true,
    },
  };
});
