import Replicate from "replicate";
import { createClerkClient } from "@clerk/clerk-sdk-node";

const clerkClient = createClerkClient({ secretKey: process.env.CLERK_SECRET_KEY });

// Helper: Sleep function
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// Helper: Retry Mechanism for Replicate API
async function createPredictionWithRetry(replicateInstance, options, maxRetries = 3) {
  for (let i = 0; i < maxRetries; i++) {
    try {
      return await replicateInstance.predictions.create(options);
    } catch (error) {
      // Check for 429 Too Many Requests
      const isRateLimit = error.message?.includes("429") || error.status === 429;
      
      if (isRateLimit && i < maxRetries - 1) {
        let waitTime = 2000; // Default 2 seconds
        
        // Try to extract retry_after from error message or object
        // Example: ... "retry_after":1 ...
        const match = error.message?.match(/"retry_after":\s*(\d+)/);
        if (match && match[1]) {
             waitTime = parseInt(match[1], 10) * 1000;
        } else if (error.retry_after) {
             waitTime = error.retry_after * 1000;
        }

        console.log(`⚠️ Rate limited (429). Retrying in ${waitTime/1000}s... (Attempt ${i + 1}/${maxRetries})`);
        await sleep(waitTime);
        continue;
      }
      throw error;
    }
  }
}

export default async (req, context) => {
  const replicate = new Replicate({
    auth: process.env.REPLICATE_API_TOKEN,
  });

  // Handle CORS
  const headers = {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
  };

  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers });
  }

  // --- GET Request: Check Prediction Status ---
  const url = new URL(req.url);
  const predictionId = url.searchParams.get("id");

  if (req.method === "GET" && predictionId) {
    try {
      // Handle Multiple IDs (Plus Mode)
      if (predictionId.includes('|')) {
          const ids = predictionId.split('|');
          const predictions = await Promise.all(ids.map(id => replicate.predictions.get(id)));
          
          // Check statuses
          const allSucceeded = predictions.every(p => p.status === "succeeded");
          const anyFailed = predictions.find(p => p.status === "failed" || p.status === "canceled");
          
          if (allSucceeded) {
              const getUrl = (p) => {
                  if (typeof p.output === 'string') return p.output;
                  if (Array.isArray(p.output) && p.output.length > 0) return p.output[0];
                  if (p.output?.url) return p.output.url.toString();
                  return "";
              };

              // Plus Mode (3 images)
              if (ids.length === 3) {
                  return new Response(JSON.stringify({
                      status: "succeeded",
                      output: {
                          front: getUrl(predictions[0]),
                          side: getUrl(predictions[1]),
                          full: getUrl(predictions[2]),
                          analysis: "Generated successfully (Plus Mode)",
                          remaining: 99
                      }
                  }), { headers });
              }
              
              // Fallback
              return new Response(JSON.stringify({
                  status: "succeeded",
                  output: {
                      front: getUrl(predictions[0]),
                      analysis: "Generated successfully",
                      remaining: 99
                  }
              }), { headers });

          } else if (anyFailed) {
              return new Response(JSON.stringify({ status: "failed", error: anyFailed.error || "One of the generations failed" }), { headers });
          } else {
              return new Response(JSON.stringify({ status: "processing" }), { headers });
          }
      }

      // Standard Single ID Logic
      const prediction = await replicate.predictions.get(predictionId);
      
      // Check if finished
      if (prediction.status === "succeeded") {
        let finalImageUrl = prediction.output;
         // Handle different output formats
        if (typeof prediction.output !== 'string') {
            if (Array.isArray(prediction.output) && prediction.output.length > 0) {
                finalImageUrl = prediction.output[0];
            } else if (prediction.output?.url) {
                finalImageUrl = prediction.output.url.toString();
            }
        }
        
        return new Response(JSON.stringify({
            status: "succeeded",
            output: {
                front: finalImageUrl,
                side: finalImageUrl, 
                full: finalImageUrl,
                analysis: "Generated successfully",
                remaining: 99
            }
        }), { headers });
      } else if (prediction.status === "failed" || prediction.status === "canceled") {
         return new Response(JSON.stringify({ status: "failed", error: prediction.error }), { headers });
      } else {
         return new Response(JSON.stringify({ status: prediction.status }), { headers });
      }
    } catch (error) {
      return new Response(JSON.stringify({ error: error.message }), { status: 500, headers });
    }
  }

  // --- POST Request: Start Prediction ---
  if (req.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405, headers });
  }

  try {
    const body = await req.json();
    const { personImage, clothImage, garmentDescription, isPlusMode, type, isMakeoverMode, makeup, lipstick, identityPreservation } = body;

    // Robust parsing of isPlusMode
    let isPlusModeBool = false;
    if (typeof isPlusMode === 'boolean') {
        isPlusModeBool = isPlusMode;
    } else if (typeof isPlusMode === 'string') {
        isPlusModeBool = (isPlusMode === 'true');
    }

    const effectivePlusMode = isPlusModeBool;
    const preservation = identityPreservation && typeof identityPreservation === 'object'
      ? identityPreservation
      : {};
    const preservationTarget = (value) => Number.isFinite(value)
      ? Math.min(100, Math.max(80, Math.round(value)))
      : 100;

    console.log("📥 Received Request Body Keys:", Object.keys(body));
    console.log("👉 isPlusMode raw:", isPlusMode, "Parsed:", isPlusModeBool);
    console.log("👉 isMakeoverMode:", isMakeoverMode);

    // 1. Verify Auth & Credits
    let userId;
    let currentCredits;
    
    try {
        const authHeader = req.headers.get("Authorization");
        if (!authHeader || !authHeader.startsWith("Bearer ")) {
            throw new Error("Missing Authorization header");
        }
        const token = authHeader.split(" ")[1];
        const verified = await clerkClient.verifyToken(token);
        userId = verified.sub; // 'sub' is the user ID
        
        const user = await clerkClient.users.getUser(userId);
        currentCredits = typeof user.publicMetadata.credits === 'number' ? user.publicMetadata.credits : 3;
        
        console.log(`👤 User ${userId} requests generation. Credits: ${currentCredits}`);
        
        // Cost Calculation
        const cost = effectivePlusMode ? 3 : 0.5;

        if (currentCredits < cost) {
            return new Response(JSON.stringify({ error: `Insufficient credits! You need ${cost} credits.` }), { status: 403, headers });
        }
        
    } catch (e) {
        console.error("Auth/Credit Check Failed:", e);
        return new Response(JSON.stringify({ error: "Unauthorized: Please login first." }), { status: 401, headers });
    }

    if (!personImage || !clothImage) {
      return new Response(JSON.stringify({ error: "Both person and cloth images are required." }), { status: 400, headers });
    }

    const ensureDataURI = (base64Str) => {
      if (typeof base64Str !== 'string') return base64Str;
      if (base64Str.startsWith('http')) return base64Str;
      if (base64Str.startsWith('data:')) return base64Str;
      return `data:image/png;base64,${base64Str}`;
    };

    const personDataURI = ensureDataURI(personImage);
    const clothDataURI = ensureDataURI(clothImage);
    const garmentType = type || 'upper_body';
    const typeHints = {
        long_dress: 'long dress (full length)',
        short_dress: 'short dress (above the knees)',
        long_skirt: 'long skirt (ankle length)',
        short_skirt: 'short skirt (above the knees)',
        shirt: 'top',
        pants: 'pants',
        jacket: 'jacket or coat',
        other: 'full body outfit (top and bottom matching)'
    };
    const baseDesc = garmentDescription || "A cool outfit";
    const typeHint = typeHints[garmentType] || '';
    const desc = typeHint ? `${baseDesc}. The garment is a ${typeHint}` : baseDesc;

    // Deduct Credit
    const cost = effectivePlusMode ? 3 : 0.5;
    await clerkClient.users.updateUserMetadata(userId, {
        publicMetadata: {
            credits: currentCredits - cost
        }
    });
    console.log(`✅ Deducted ${cost} credit(s). New balance: ${currentCredits - cost}`);

    // Select Model
    const modelOwner = "google";
    const modelName = "nano-banana-2.1";
    
    console.log(`🚀 Starting Replicate prediction (${modelOwner}/${modelName})... [Plus Mode: ${effectivePlusMode}]`);

    // Fetch latest version ID dynamically
    const modelData = await replicate.models.get(modelOwner, modelName);
    const versionId = modelData.latest_version.id;

    const faceTarget = preservationTarget(preservation.face);
    const hairTarget = preservationTarget(preservation.hair);
    const expressionTarget = preservationTarget(preservation.expression);
    const preservationInstruction = `Preserve the person's facial identity and features with a target strength of ${faceTarget}%, preserve the original hairstyle, hair color, and hairline with a target strength of ${hairTarget}%, and keep the original facial expression unchanged with a target strength of ${expressionTarget}%. These percentages are guidance targets, not guaranteed output measurements.`;
    let promptText = effectivePlusMode
      ? `Part 1: Reference Person (First Image). Part 2: Target Garment (Second Image). Part 3: A photo of a person wearing ${desc}. Perform the swap only on the garment regions. ${preservationInstruction}`
      : `Part 1: Reference Person (First Image). Part 2: Target Garment (Second Image). Part 3: A photo of a person wearing ${desc}. Change only the clothing. ${preservationInstruction}`;

    if (isMakeoverMode) {
        promptText += " IMPORTANT: The user wants a complete makeover. REMOVE any existing pants, trousers, or bottom garments the person is wearing and show bare legs if the new garment is a dress or skirt. CHANGE the shoes to be fashionable and matching the new outfit.";
    }

    let negativePrompt = "shadows, dark spots, blemishes, blur, low quality, artifacts";

    if (makeup && makeup !== 'default' && makeup !== 'Default') {
        if (makeup === 'No Makeup') {
             promptText += " The person must have a completely natural face with NO makeup. REMOVE any existing makeup, lipstick, eyeshadow, eyeliner, blush, and foundation. The face should look fresh, clean, and 100% natural bare skin.";
             negativePrompt += ", makeup, cosmetics, lipstick, eyeshadow, mascara, foundation, blush, painted face, unnatural skin";
        } else {
             promptText += ` Apply ${makeup} style to the person's face.`;
        }
    }

    if (lipstick && lipstick !== 'default' && lipstick !== 'Default') {
        promptText += ` Apply ${lipstick} to the person's lips.`;
    }

    const inputPayload = effectivePlusMode
      ? {
          prompt: promptText,
          negative_prompt: negativePrompt,
          image_input: [personDataURI, clothDataURI],
          aspect_ratio: "match_input_image",
          output_format: "jpg",
          resolution: "4K",
          safety_filter_level: "block_only_high",
          num_inference_steps: 25
        }
      : {
          prompt: promptText,
          image_input: [personDataURI, clothDataURI],
          aspect_ratio: "match_input_image",
          resolution: "2K",
          google_search: false,
          image_search: false,
          output_format: "jpg"
        };

    // If Plus Mode, we generate 3 distinct views
    if (effectivePlusMode) {
         console.log("🚀 Starting Plus Mode Prediction (3 views)...");
         
         const prompts = [
            { type: 'front', text: `Part 1: Reference Person (First Image). Part 2: Target Garment (Second Image). Part 3: Half-body portrait of a person wearing ${desc}. Preserve the original person's face and identity with 100% accuracy, perform the swap only on the garment regions. FRAMING: From the top of the head down to the mid-thighs only. The camera is CLOSE to the subject. DO NOT show the lower legs or feet. The bottom of the image MUST end at the thighs. This is a ZOOMED-IN view, significantly closer than a full body shot. High quality, realistic.` },
            { type: 'side', text: `Part 1: Reference Person (First Image). Part 2: Target Garment (Second Image). Part 3: Side profile view of a person wearing ${desc}. Preserve the original person's face and identity with 100% accuracy, perform the swap only on the garment regions. High quality, realistic.` },
            { type: 'full', text: `Part 1: Reference Person (First Image). Part 2: Target Garment (Second Image). Part 3: Full body, head-to-toe shot of a person wearing ${desc}. Preserve the original person's face and identity with 100% accuracy, perform the swap only on the garment regions. The full body must be visible from head to feet, including legs and shoes, not cropped. The person is wearing the garment shown in the second image. High quality, realistic.` }
         ];

         // Create 3 predictions in parallel
         const predictions = await Promise.all(prompts.map(p => 
            createPredictionWithRetry(replicate, {
                version: versionId,
                input: {
                    ...inputPayload,
                    prompt: `${p.text} ${preservationInstruction}`
                }
            })
         ));

         const predictionIds = predictions.map(p => p.id).join('|');
         console.log("✅ Plus Mode Predictions created:", predictionIds);

         return new Response(JSON.stringify({ 
            id: predictionIds, 
            status: "starting",
            cost: cost
        }), { status: 202, headers });
    }

    // Standard Mode (Single Image)
    const prediction = await createPredictionWithRetry(replicate, {
      version: versionId,
      input: inputPayload
    });

    console.log("✅ Prediction created:", prediction.id);

    // Return the prediction ID immediately
    return new Response(JSON.stringify({ 
        id: prediction.id, 
        status: prediction.status 
    }), { status: 202, headers });

  } catch (error) {
    console.error("❌ Error starting prediction:", error);
    return new Response(JSON.stringify({ error: error.message }), { status: 500, headers });
  }
};
