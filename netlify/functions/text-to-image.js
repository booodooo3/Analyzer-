
import Replicate from "replicate";
import { createClerkClient } from "@clerk/clerk-sdk-node";
import { extractReplicateOutputUrl } from "../../src/services/replicateOutput.js";

const clerkClient = createClerkClient({ secretKey: process.env.CLERK_SECRET_KEY });

const prepareReplicateImage = (image) => {
  if (typeof image !== "string" || !image.trim()) {
    throw new Error("Reference images must be non-empty image strings.");
  }

  if (image.startsWith("data:")) {
    const match = /^data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/]+={0,2})$/i.exec(image);
    if (!match) {
      throw new Error("Invalid image data. Please upload a supported image.");
    }

    return new Blob([Buffer.from(match[2], "base64")], { type: match[1] });
  }

  try {
    const imageUrl = new URL(image);
    if (imageUrl.protocol === "http:" || imageUrl.protocol === "https:") return image;
  } catch {
    throw new Error("Reference images must be valid HTTP(S) URLs or base64 image data.");
  }

  throw new Error("Reference images must be valid HTTP(S) URLs or base64 image data.");
};

export const createTextToImageHandler = (billingFeature) => async (req, context) => {
  const replicate = new Replicate({
    auth: process.env.REPLICATE_API_TOKEN,
    fetch: async (input, init) => {
      const response = await fetch(input, init);
      if (response.status === 422) {
        const responseText = await response.clone().text();
        console.error("Replicate 422 response.text:", responseText);
      }
      return response;
    },
  });

  const headers = {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "POST, GET, OPTIONS, DELETE",
  };

  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers });
  }

  // --- GET Request: Check Prediction Status ---
  const url = new URL(req.url);
  const predictionId = url.searchParams.get("id");

  if (req.method === "GET" && predictionId) {
    try {
      const prediction = await replicate.predictions.get(predictionId);
      
      if (prediction.status === "succeeded") {
        const finalImageUrl = extractReplicateOutputUrl(prediction.output);
        if (!finalImageUrl) {
          return new Response(JSON.stringify({
            status: "failed",
            error: "Prediction succeeded but returned no usable image URL.",
          }), { headers });
        }
        
        return new Response(JSON.stringify({
            status: "succeeded",
            output: finalImageUrl
        }), { headers });
      } else if (prediction.status === "failed" || prediction.status === "canceled") {
         return new Response(JSON.stringify({ status: "failed", error: prediction.error }), { headers });
      } else {
         return new Response(JSON.stringify({ status: prediction.status }), { headers });
      }
    } catch (error) {
      const status = Number.isInteger(error?.response?.status) ? error.response.status : 500;
      console.error("Replicate prediction lookup failed", { predictionId, status, error: error.message });
      return new Response(JSON.stringify({ error: error.message || "Failed to fetch prediction." }), { status, headers });
    }
  }

  // --- DELETE Request: Cancel Generation ---
  if (req.method === "DELETE" && predictionId) {
    try {
      const authHeader = req.headers.get("Authorization");
      if (!authHeader || !authHeader.startsWith("Bearer ")) {
        return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401, headers });
      }
      const token = authHeader.split(" ")[1];
      const verified = await clerkClient.verifyToken(token);
      const userId = verified.sub;
      const user = await clerkClient.users.getUser(userId);
      const predictionCosts = user.privateMetadata?.textToImagePredictionCosts;
      const refundCost = predictionCosts?.[predictionId];
      if (typeof refundCost !== "number" || !Number.isFinite(refundCost)) {
        return new Response(JSON.stringify({ error: "Prediction not found for this user." }), { status: 404, headers });
      }

      const prediction = await replicate.predictions.cancel(predictionId);
      const currentCredits = typeof user.publicMetadata.credits === "number" ? user.publicMetadata.credits : 3;
      const shouldRefund = prediction && (prediction.status === "canceled" || prediction.status === "failed");
      const remainingCosts = { ...predictionCosts };
      delete remainingCosts[predictionId];

      await clerkClient.users.updateUserMetadata(userId, {
        ...(shouldRefund ? { publicMetadata: { credits: currentCredits + refundCost } } : {}),
        privateMetadata: { textToImagePredictionCosts: remainingCosts },
      });

      if (shouldRefund) {
        console.log(`✅ TextToImage: Refunded ${refundCost}. New balance: ${currentCredits + refundCost}`);
      }

      return new Response(JSON.stringify({ status: "canceled" }), { headers });
    } catch (error) {
      return new Response(JSON.stringify({ error: error.message }), { status: 500, headers });
    }
  }

  // --- POST Request: Start Generation ---
  if (req.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405, headers });
  }

  try {
    const body = await req.json();
    const {
      images,
      prompt,
      model = "bytedance/seedream-4.5",
      size = "4K",
      outputFormat = "jpeg",
    } = body;

    if (images !== undefined && !Array.isArray(images)) {
      return new Response(JSON.stringify({ error: "Reference images must be provided as an array." }), { status: 400, headers });
    }

    let replicateImages = images;
    if (Array.isArray(images)) {
      try {
        replicateImages = images.map(prepareReplicateImage);
      } catch (error) {
        return new Response(JSON.stringify({ error: error.message }), { status: 400, headers });
      }
    }

    if (billingFeature === "smart-style-changer" && size !== "2K" && size !== "4K") {
      return new Response(JSON.stringify({ error: "Unsupported Smart Style Changer resolution." }), { status: 400, headers });
    }

    // 1. Verify Auth & Credits
    let userId;
    let currentCredits;
    const cost = billingFeature === "smart-style-changer" && size === "4K" ? 1 : 0.5;
    
    try {
        const authHeader = req.headers.get("Authorization");
        if (!authHeader || !authHeader.startsWith("Bearer ")) {
            throw new Error("Missing Authorization header");
        }
        const token = authHeader.split(" ")[1];
        const verified = await clerkClient.verifyToken(token);
        userId = verified.sub;
        
        const user = await clerkClient.users.getUser(userId);
        currentCredits = typeof user.publicMetadata.credits === 'number' ? user.publicMetadata.credits : 3;
        
        if (currentCredits < cost) {
            return new Response(JSON.stringify({ error: `Insufficient credits! You need ${cost} credit for this generation.` }), { status: 403, headers });
        }
        
        // Deduct Credits
        await clerkClient.users.updateUserMetadata(userId, {
            publicMetadata: {
                credits: currentCredits - cost
            }
        });
        console.log(`✅ TextToImage: Deducted ${cost}. New balance: ${currentCredits - cost}`);

    } catch (e) {
        console.error("Auth/Credit Check Failed:", e);
        return new Response(JSON.stringify({ error: "Unauthorized: Please login first." }), { status: 401, headers });
    }

    // 2. Prepare input for the selected Replicate model
    // Accept aspectRatio from frontend, fallback to match_input_image
    let aspect = body.aspectRatio || "match_input_image";
    if (aspect === "Match Input Image") aspect = "match_input_image";
    const input = model === "google/nano-banana-2.1"
      ? {
          prompt: prompt || "A creative image",
          resolution: size,
          aspect_ratio: aspect,
          output_format: outputFormat === "jpeg" ? "jpg" : outputFormat,
          google_search: false,
          image_search: false,
        }
      : {
          prompt: prompt || "A creative image",
          size: size,
          aspect_ratio: aspect,
          output_format: outputFormat,
          disable_safety_checker: true,
        };

    if (replicateImages && replicateImages.length > 0) {
      input.image_input = replicateImages;
    } else {
      // Fallback if no image provided
      input.aspect_ratio = "1:1"; 
      delete input.image_input;
    }

    // 3. Call Replicate
    console.log(`🚀 Starting TextToImage generation with prompt: ${input.prompt}, model: ${model}`);

    const prediction = await replicate.predictions.create({
      model: model,
      input: input
    });

    const user = await clerkClient.users.getUser(userId);
    const predictionCosts = user.privateMetadata?.textToImagePredictionCosts;
    await clerkClient.users.updateUserMetadata(userId, {
      privateMetadata: {
        textToImagePredictionCosts: {
          ...(predictionCosts && typeof predictionCosts === "object" ? predictionCosts : {}),
          [prediction.id]: cost,
        },
      },
    });

    return new Response(JSON.stringify({ id: prediction.id, status: prediction.status }), { headers });

  } catch (error) {
    console.error("Handler Error:", error);
    const status = Number.isInteger(error?.response?.status) ? error.response.status : 500;
    return new Response(JSON.stringify({ error: error.message || "Internal Server Error" }), { status, headers });
  }
};

export default createTextToImageHandler();
