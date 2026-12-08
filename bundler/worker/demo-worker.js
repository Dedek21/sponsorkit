export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== "/" && url.pathname !== "/demo.mp4") {
      return new Response("SponsorKit demo video — watch at /demo.mp4\n", {
        status: 200,
        headers: { "content-type": "text/plain" },
      });
    }
    const video = await env.DEMO_KV.get("demo.mp4", "arrayBuffer");
    if (!video) return new Response("not found", { status: 404 });
    const total = video.byteLength;
    const range = request.headers.get("range");
    if (range) {
      const m = /bytes=(\d*)-(\d*)/.exec(range);
      if (m) {
        const start = m[1] === "" ? Math.max(0, total - parseInt(m[2] || "0", 10)) : parseInt(m[1], 10);
        const end = m[2] === "" ? total - 1 : Math.min(total - 1, parseInt(m[2], 10));
        if (start < total && end >= start) {
          return new Response(video.slice(start, end + 1), {
            status: 206,
            headers: {
              "content-type": "video/mp4",
              "content-range": `bytes ${start}-${end}/${total}`,
              "accept-ranges": "bytes",
              "content-length": String(end - start + 1),
              "cache-control": "public, max-age=86400",
            },
          });
        }
      }
    }
    return new Response(video, {
      headers: {
        "content-type": "video/mp4",
        "accept-ranges": "bytes",
        "content-length": String(total),
        "cache-control": "public, max-age=86400",
      },
    });
  },
};
