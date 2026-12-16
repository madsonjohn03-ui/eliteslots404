const express = require("express");
const { createClient } = require("@supabase/supabase-js");
const fetch = require("node-fetch");
const path = require("path");
const crypto = require("crypto");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: "5mb" }));
app.use(express.urlencoded({ extended: true }));

// Admin access is available behind a password, even when the public site is geo-blocked.
function isAdminAuthorized(req) {
  const expected = process.env.ADMIN_PASSWORD;
  const authorization = String(req.headers.authorization || "");
  const prefix = "Bearer ";

  if (!expected || !authorization.toLowerCase().startsWith(prefix.toLowerCase())) return false;

  const expectedBuffer = Buffer.from(expected, "utf8");
  const providedBuffer = Buffer.from(authorization.slice(prefix.length).trim(), "utf8");

  return expectedBuffer.length === providedBuffer.length &&
    crypto.timingSafeEqual(expectedBuffer, providedBuffer);
}

function requireAdmin(req, res, next) {
  if (!process.env.ADMIN_PASSWORD) {
    return res.status(503).json({
      error: "Admin password is not configured. Add ADMIN_PASSWORD in Render Environment."
    });
  }

  if (!isAdminAuthorized(req)) {
    return res.status(401).json({ error: "Invalid admin password. Please sign in again." });
  }

  next();
}

// Block Hungarian public traffic. Only the admin shell, its logo, public casino
// data, and password-authenticated write operations are exempted.
app.use((req, res, next) => {
  const visitorCountry = String(req.headers["cf-ipcountry"] || "").toUpperCase();
  if (visitorCountry !== "HU") return next();

  const isAdminShell = req.method === "GET" &&
    ["/admin.html", "/brand-logo.webp", "/favicon.svg", "/api/admin/check", "/api/casinos"].includes(req.path);

  const isCasinoCollectionWrite = req.path === "/api/casinos" &&
    ["POST", "PUT", "DELETE"].includes(req.method);

  const isCasinoItemWrite = req.path.startsWith("/api/casinos/") &&
    req.path.split("/").length === 4 &&
    ["PUT", "DELETE"].includes(req.method);

  const isCasinoWrite = (isCasinoCollectionWrite || isCasinoItemWrite) &&
    isAdminAuthorized(req);
  const isAdminUpload = req.method === "POST" &&
    req.path === "/api/admin/upload" &&
    isAdminAuthorized(req);

  if (isAdminShell || isCasinoWrite || isAdminUpload) return next();

  return res.status(403).type("html").send(`
    <!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>Access unavailable</title>
        <style>
          body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; box-sizing: border-box; background: #08090f; color: #f8fafc; font-family: Arial, sans-serif; text-align: center; }
          main { max-width: 560px; padding: 36px; border: 1px solid #3b3154; border-radius: 18px; background: #171b26; }
          h1 { color: #c4b5fd; font-size: 28px; }
          p { color: #c4bdcf; line-height: 1.7; }
        </style>
      </head>
      <body>
        <main>
          <h1>Access unavailable</h1>
          <p>This website is not available from your current location.</p>
          <p>18+ only. Please follow the laws and regulations that apply where you are.</p>
        </main>
      </body>
    </html>
  `);
});
app.use(express.static("public"));

const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_KEY;

const supabase = createClient(supabaseUrl, supabaseKey, {
  global: { fetch }
});

function slugify(text) {
  return String(text || "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\s-]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-");
}

app.get("/api/admin/check", requireAdmin, (req, res) => {
  res.json({ success: true });
});

app.post("/api/admin/upload", requireAdmin, async (req, res) => {
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!serviceRoleKey) {
    return res.status(503).json({
      error: "Image uploads are not configured. Add SUPABASE_SERVICE_ROLE_KEY in Render Environment."
    });
  }

  const extensionByMime = {
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
    "image/gif": "gif"
  };
  const mimeType = String(req.body && req.body.mimeType || "").toLowerCase();
  const extension = extensionByMime[mimeType];
  const base64 = String(req.body && req.body.base64 || "").replace(/^data:[^,]+,/, "");

  if (!extension || !base64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
    return res.status(400).json({ error: "Choose a JPG, PNG, WEBP or GIF image." });
  }

  const imageBuffer = Buffer.from(base64, "base64");
  if (!imageBuffer.length || imageBuffer.length > 3 * 1024 * 1024) {
    return res.status(400).json({ error: "The image must be smaller than 3 MB." });
  }

  const normalizedBase64 = imageBuffer.toString("base64").replace(/=+$/, "");
  if (normalizedBase64 !== base64.replace(/=+$/, "")) {
    return res.status(400).json({ error: "The uploaded image data is invalid." });
  }

  const isValidImage =
    (mimeType === "image/jpeg" && imageBuffer[0] === 0xff && imageBuffer[1] === 0xd8 && imageBuffer[2] === 0xff) ||
    (mimeType === "image/png" && imageBuffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) ||
    (mimeType === "image/webp" && imageBuffer.toString("ascii", 0, 4) === "RIFF" && imageBuffer.toString("ascii", 8, 12) === "WEBP") ||
    (mimeType === "image/gif" && ["GIF87a", "GIF89a"].includes(imageBuffer.toString("ascii", 0, 6)));

  if (!isValidImage) {
    return res.status(400).json({ error: "The file content does not match its image type." });
  }

  try {
    const storageAdmin = createClient(supabaseUrl, serviceRoleKey, { global: { fetch } });
    const bucketName = "casino-assets";
    const { data: bucketInfo, error: bucketCheckError } = await storageAdmin.storage.getBucket(bucketName);

    if (bucketCheckError || !bucketInfo) {
      const { error: createBucketError } = await storageAdmin.storage.createBucket(bucketName, {
        public: true,
        fileSizeLimit: "3MB",
        allowedMimeTypes: Object.keys(extensionByMime)
      });
      if (createBucketError && !/already exists|duplicate/i.test(createBucketError.message || "")) {
        return res.status(500).json({ error: "Could not prepare image storage: " + createBucketError.message });
      }
    } else {
      const { error: updateBucketError } = await storageAdmin.storage.updateBucket(bucketName, {
        public: true,
        fileSizeLimit: "3MB",
        allowedMimeTypes: Object.keys(extensionByMime)
      });
      if (updateBucketError) {
        return res.status(500).json({ error: "Could not configure image storage: " + updateBucketError.message });
      }
    }

    const filePath = "casinos/" + Date.now() + "-" + crypto.randomBytes(6).toString("hex") + "." + extension;
    const { error: uploadError } = await storageAdmin.storage.from(bucketName).upload(filePath, imageBuffer, {
      contentType: mimeType,
      cacheControl: "31536000",
      upsert: false
    });
    if (uploadError) {
      return res.status(500).json({ error: "Image upload failed: " + uploadError.message });
    }

    const { data: publicUrlData } = storageAdmin.storage.from(bucketName).getPublicUrl(filePath);
    if (!publicUrlData || !publicUrlData.publicUrl) {
      return res.status(500).json({ error: "The image was uploaded, but its public URL could not be created." });
    }
    res.json({ success: true, url: publicUrlData.publicUrl });
  } catch (error) {
    res.status(500).json({ error: "Image upload failed: " + error.message });
  }
});

app.get("/api/casinos", async (req, res) => {
  const { data, error } = await supabase
    .from("casinos")
    .select("*")
    .order("sort_order", { ascending: true, nullsFirst: false })
    .order("top_pick", { ascending: false })
    .order("id", { ascending: false });

  if (error) {
    return res.status(500).json({ error: error.message });
  }

  res.json(data);
});

app.get("/api/casinos/:slug", async (req, res) => {
  const slug = req.params.slug;

  const { data, error } = await supabase
    .from("casinos")
    .select("*")
    .eq("slug", slug)
    .maybeSingle();

  if (error) {
    return res.status(500).json({ error: error.message });
  }

  if (!data) {
    return res.status(404).json({ error: "Casino not found" });
  }

  res.json(data);
});

app.post("/api/casinos", requireAdmin, async (req, res) => {
  const {
    name,
    bonus,
    link,
    rating,
    logo,
    badge,
    feature_1,
    feature_2,
    feature_3,
    feature_4,
    sort_order,
    slug,
    review_title,
    meta_description,
    review_text,
    pros,
    cons,
    faq
  } = req.body;

  const top_pick = req.body.top_pick === "on";

  const payload = {
    name,
    bonus,
    link,
    rating: Number(rating),
    logo: logo || null,
    badge: badge || null,
    top_pick,
    feature_1: feature_1 || null,
    feature_2: feature_2 || null,
    feature_3: feature_3 || null,
    feature_4: feature_4 || null,
    sort_order: sort_order ? Number(sort_order) : null,
    slug: slug ? slugify(slug) : slugify(name),
    review_title: review_title || null,
    meta_description: meta_description || null,
    review_text: review_text || null,
    pros: pros || null,
    cons: cons || null,
    faq: faq || null
  };

  const { data, error } = await supabase
    .from("casinos")
    .insert([payload])
    .select();

  if (error) {
    return res.status(500).json({ error: error.message });
  }

  res.json({ success: true, data });
});

app.put("/api/casinos/:id", requireAdmin, async (req, res) => {
  const id = req.params.id;

  const {
    name,
    bonus,
    link,
    rating,
    logo,
    badge,
    feature_1,
    feature_2,
    feature_3,
    feature_4,
    sort_order,
    slug,
    review_title,
    meta_description,
    review_text,
    pros,
    cons,
    faq
  } = req.body;

  const top_pick = req.body.top_pick === "on";

  const payload = {
    name,
    bonus,
    link,
    rating: Number(rating),
    logo: logo || null,
    badge: badge || null,
    top_pick,
    feature_1: feature_1 || null,
    feature_2: feature_2 || null,
    feature_3: feature_3 || null,
    feature_4: feature_4 || null,
    sort_order: sort_order ? Number(sort_order) : null,
    slug: slug ? slugify(slug) : slugify(name),
    review_title: review_title || null,
    meta_description: meta_description || null,
    review_text: review_text || null,
    pros: pros || null,
    cons: cons || null,
    faq: faq || null
  };

  const { data, error } = await supabase
    .from("casinos")
    .update(payload)
    .eq("id", id)
    .select();

  if (error) {
    return res.status(500).json({ error: error.message });
  }

  res.json({ success: true, data });
});

app.delete("/api/casinos/:id", requireAdmin, async (req, res) => {
  const id = req.params.id;

  const { error } = await supabase
    .from("casinos")
    .delete()
    .eq("id", id);

  if (error) {
    return res.status(500).json({ error: error.message });
  }

  res.json({ success: true });
});

app.post("/api/casinos/:id/click", async (req, res) => {
  const id = req.params.id;

  const { data: current, error: fetchError } = await supabase
    .from("casinos")
    .select("clicks")
    .eq("id", id)
    .maybeSingle();

  if (fetchError) {
    return res.status(500).json({ error: fetchError.message });
  }

  if (!current) {
    return res.status(404).json({ error: "Casino not found" });
  }

  const nextClicks = Number(current.clicks || 0) + 1;

  const { error: updateError } = await supabase
    .from("casinos")
    .update({ clicks: nextClicks })
    .eq("id", id);

  if (updateError) {
    return res.status(500).json({ error: updateError.message });
  }

  res.json({ success: true, clicks: nextClicks });
});

app.get("/casino/:slug", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "casino.html"));
});

app.listen(PORT, () => {
  console.log("RUNNING ON PORT " + PORT);
});
