exports.handler = async function (event) {
  // CORS & preflight
  if (event.httpMethod === "OPTIONS") {
    return {
      statusCode: 204,
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
      },
      body: "",
    };
  }
  try {
    const body = JSON.parse(event.body || "{}");

    const apiKey = process.env.GEMINI_API_KEY;
    const appsScriptUrl = process.env.APPS_SCRIPT_URL; // Google Apps Script WebApp URL (optional)
    if (!apiKey) {
      return {
        statusCode: 500,
        headers: { "Access-Control-Allow-Origin": "*" },
        body: JSON.stringify({ error: "Missing GEMINI_API_KEY" }),
      };
    }

    const primaryModel = process.env.GEMINI_MODEL || "gemini-2.5-flash-latest";
    const fallbackModel = "gemini-2.0-flash-latest";
    const apiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${primaryModel}:generateContent?key=${apiKey}`;
    const maxOutputTokens =
      Number(process.env.GEMINI_MAX_OUTPUT_TOKENS || 10000) || 10000;

    // Backward compatibility: direct prompt + imageBase64
    if (body.prompt && body.imageBase64 && !body.mode) {
      const payload = {
        contents: [
          {
            parts: [
              { text: body.prompt },
              {
                inlineData: {
                  mimeType: "image/jpeg",
                  data: body.imageBase64.split(",")[1],
                },
              },
            ],
          },
        ],
        safetySettings: [
          { category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_NONE" },
          { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_NONE" },
          {
            category: "HARM_CATEGORY_SEXUALLY_EXPLICIT",
            threshold: "BLOCK_NONE",
          },
          {
            category: "HARM_CATEGORY_DANGEROUS_CONTENT",
            threshold: "BLOCK_NONE",
          },
        ],
        generationConfig: {
          temperature: 0.2,
          topP: 0.8,
          maxOutputTokens,
          responseMimeType: "application/json",
        },
      };

      const response = await fetch(apiUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      let result = await response.json();
      if (!response.ok && result?.error?.status === "NOT_FOUND") {
        // 모델 접근 불가 → 폴백 모델로 재시도
        const fbUrl = `https://generativelanguage.googleapis.com/v1beta/models/${fallbackModel}:generateContent?key=${apiKey}`;
        const fbResp = await fetch(fbUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        const fbJson = await fbResp.json();
        return {
          statusCode: fbResp.status,
          headers: { "Access-Control-Allow-Origin": "*" },
          body: JSON.stringify(fbJson),
        };
      }
      return {
        statusCode: response.ok ? 200 : response.status,
        headers: { "Access-Control-Allow-Origin": "*" },
        body: JSON.stringify(result),
      };
    }

    // Integrated flow: create (sheet) -> analyze -> update (sheet)
    const {
      mode,
      requestId,
      name,
      contact,
      timestamp,
      imageBase64,
      consent,
      clientId,
      visitorId,
      ip,
      ua,
      lang,
      referrer,
      diagnostics,
    } = body;

    if (mode !== "full") {
      return {
        statusCode: 400,
        body: JSON.stringify({
          error:
            "Invalid request: expected mode 'full' or {prompt,imageBase64}",
        }),
      };
    }
    if (!imageBase64 || !requestId || !name || !contact) {
      return {
        statusCode: 400,
        body: JSON.stringify({
          error:
            "Missing required fields (imageBase64, requestId, name, contact)",
        }),
      };
    }

    // 1) Analyze via Gemini (우선 실행 - 사용자 대기시간 최소화)
    const diagnosticsEnabled = !!diagnostics;
    const combinedPrompt = (
      diagnosticsEnabled
        ? `You are a brutally honest but fair profile picture evaluator with a witty and friendly personality.
Follow the rules strictly and respond with JSON only.

1) Validation:
- Determine if the image is a real photograph of a single person suitable for a profile photo.
- Consider invalid if: AI-generated, illustration/anime/character, celebrity, group photo, face severely occluded, extremely low quality, excessive filter.
- Always include a detailed validation breakdown under "validation" with the following keys:
  {
    "isRealPhotograph": boolean,
    "numFaces": integer,
    "isSinglePerson": boolean,
    "aiGeneratedLikelihood": number (0~1),
    "illustrationLikelihood": number (0~1),
    "celebrityLikelihood": number (0~1),
    "groupPhotoLikelihood": number (0~1),
    "faceOcclusionSeverity": number (0~1),
    "imageQualityScore": integer (0~100),
    "excessiveFilterLikelihood": number (0~1),
    "reasons": string[] // concise Korean bullet points explaining key factors
  }
- If invalid, return:
{
  "isValid": false,
  "reason": "한국어로 짧고 친절하지만 위트있는 이유",
  "validation": { ...as described above }
}

2) Analysis (only if valid):
- Analyze this image on a scale of 0 to 100 for '인물'(Figure), '배경'(Background), and '감성'(Vibe).
- You MUST include ALL analysis keys. Each critique must be 35~80 chars, concrete, and reference observable attributes (예: 조명, 구도, 피부톤, 초점, 배경요소). Avoid generic phrases like "무난", "안정적" unless truly justified with specifics.
- The JSON MUST include all of the following keys, and MAY include the extra "validation" object:
{
  "isValid": true,
  "figureScore": 0-100 정수,
  "backgroundScore": 0-100 정수,
  "vibeScore": 0-100 정수,
  "figureCritique": "한국어로 신랄하지만 공정하고 귀엽고 친절한 톤",
  "backgroundCritique": "한국어로 신랄하지만 공정하고 귀엽고 친절한 톤",
  "vibeCritique": "한국어로 신랄하지만 공정하고 귀엽고 친절한 톤",
  "finalCritique": "한국어 한 문장 위트있는 요약",
  "validation": { ...same schema as above }
}
- Scores must be integers in 0~100.
- All text must be in Korean, brutally honest yet fair, witty and friendly.
- Output MUST be JSON only. No markdown, code fences, or extra commentary.`
        : `You are a brutally honest but fair profile picture evaluator with a witty and friendly personality.
Follow the rules strictly and respond with JSON only.

1) Validation:
- Check if the input image is a real photograph of a single person and suitable for a profile photo.
- Consider invalid if: AI-generated, illustration/anime/character, celebrity, group photo, face severely occluded, extremely low quality, excessive filter.
- If invalid, return ONLY:
{
  "isValid": false,
  "reason": "한국어로 짧고 친절하지만 위트있는 이유"
}

2) Analysis (only if valid):
- Analyze this image on a scale of 0 to 100 for '인물'(Figure), '배경'(Background), and '감성'(Vibe).
- You MUST include ALL analysis keys. Each critique must be 35~80 chars, concrete, and reference observable attributes (예: 조명, 구도, 피부톤, 초점, 배경요소). Avoid generic phrases like "무난", "안정적" unless truly justified with specifics.
- The JSON object MUST contain exactly these keys and only these keys:
{
  "isValid": true,
  "figureScore": 0-100 정수,
  "backgroundScore": 0-100 정수,
  "vibeScore": 0-100 정수,
  "figureCritique": "한국어로 신랄하지만 공정하고 귀엽고 친절한 톤",
  "backgroundCritique": "한국어로 신랄하지만 공정하고 귀엽고 친절한 톤",
  "vibeCritique": "한국어로 신랄하지만 공정하고 귀엽고 친절한 톤",
  "finalCritique": "한국어 한 문장 위트있는 요약"
}
- Scores must be integers in 0~100.
- All text must be in Korean, brutally honest yet fair, witty and friendly.
- Output MUST be JSON only. No markdown, code fences, or extra commentary.`
    ).trim();

    // Response schema to constrain JSON size/shape and avoid MAX_TOKENS overflow
    const validationSchema = {
      type: "object",
      properties: {
        isRealPhotograph: { type: "boolean" },
        numFaces: { type: "integer", minimum: 0, maximum: 10 },
        isSinglePerson: { type: "boolean" },
        aiGeneratedLikelihood: { type: "number", minimum: 0, maximum: 1 },
        illustrationLikelihood: { type: "number", minimum: 0, maximum: 1 },
        celebrityLikelihood: { type: "number", minimum: 0, maximum: 1 },
        groupPhotoLikelihood: { type: "number", minimum: 0, maximum: 1 },
        faceOcclusionSeverity: { type: "number", minimum: 0, maximum: 1 },
        imageQualityScore: { type: "integer", minimum: 0, maximum: 100 },
        excessiveFilterLikelihood: { type: "number", minimum: 0, maximum: 1 },
        reasons: {
          type: "array",
          items: { type: "string", maxLength: 80 },
          maxItems: 6,
        },
      },
    };

    // 단일 스키마: isValid 필수, 나머지는 선택. enum/oneOf/additionalProperties 미사용
    const responseSchema = {
      type: "object",
      required: ["isValid"],
      properties: {
        isValid: { type: "boolean" },
        reason: { type: "string", maxLength: 120 },
        figureScore: { type: "integer", minimum: 0, maximum: 100 },
        backgroundScore: { type: "integer", minimum: 0, maximum: 100 },
        vibeScore: { type: "integer", minimum: 0, maximum: 100 },
        figureCritique: { type: "string", maxLength: 200 },
        backgroundCritique: { type: "string", maxLength: 200 },
        vibeCritique: { type: "string", maxLength: 200 },
        finalCritique: { type: "string", maxLength: 120 },
        validation: validationSchema,
      },
    };

    const payload = {
      contents: [
        {
          parts: [
            { text: combinedPrompt },
            {
              inlineData: {
                mimeType: "image/jpeg",
                data: imageBase64.split(",")[1],
              },
            },
          ],
        },
      ],
      safetySettings: [
        { category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_NONE" },
        { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_NONE" },
        {
          category: "HARM_CATEGORY_SEXUALLY_EXPLICIT",
          threshold: "BLOCK_NONE",
        },
        {
          category: "HARM_CATEGORY_DANGEROUS_CONTENT",
          threshold: "BLOCK_NONE",
        },
      ],
      generationConfig: {
        temperature: 0.5,
        topP: 0.8,
        maxOutputTokens,
        responseMimeType: "application/json",
        responseSchema,
      },
    };

    const response = await fetch(apiUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    let gemini = await response.json();
    if (!response.ok && gemini?.error?.status === "NOT_FOUND") {
      const fbUrl = `https://generativelanguage.googleapis.com/v1beta/models/${fallbackModel}:generateContent?key=${apiKey}`;
      const fbResp = await fetch(fbUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      gemini = await fbResp.json();
      return {
        statusCode: fbResp.status,
        headers: { "Access-Control-Allow-Origin": "*" },
        body: JSON.stringify(gemini),
      };
    } else if (!response.ok) {
      return {
        statusCode: response.status,
        headers: { "Access-Control-Allow-Origin": "*" },
        body: JSON.stringify(gemini),
      };
    }

    const text = gemini?.candidates?.[0]?.content?.parts?.[0]?.text || "";
    const jsonText = (text || "").replace(/```json\n?|```/g, "").trim();
    let analysisResult;
    try {
      analysisResult = JSON.parse(jsonText);
    } catch (_) {
      return {
        statusCode: 502,
        headers: { "Access-Control-Allow-Origin": "*" },
        body: JSON.stringify({ error: "Invalid Gemini response", raw: gemini }),
      };
    }

    // Normalize: ensure all fields when valid
    const fillDefaults =
      (process.env.FILL_DEFAULTS || "true").toLowerCase() !== "false";
    function normalizeAnalysis(r) {
      if (!r || !r.isValid) return r;
      const ensureIntOr = (v, d) =>
        Number.isInteger(v) && v >= 0 && v <= 100 ? v : d;
      const defFigure = "인물 표현이 안정적이에요.";
      const defBg = "배경이 전반적으로 무난해요.";
      const defVibe = "감성이 무난하고 편안해요.";
      const out = { ...r };
      out.figureScore = ensureIntOr(
        r.figureScore,
        fillDefaults ? 50 : r.figureScore
      );
      out.backgroundScore = ensureIntOr(
        r.backgroundScore,
        fillDefaults ? 50 : r.backgroundScore
      );
      out.vibeScore = ensureIntOr(r.vibeScore, fillDefaults ? 50 : r.vibeScore);

      if (fillDefaults) {
        out.figureCritique =
          typeof r.figureCritique === "string" && r.figureCritique.trim()
            ? r.figureCritique
            : defFigure;
        out.backgroundCritique =
          typeof r.backgroundCritique === "string" &&
          r.backgroundCritique.trim()
            ? r.backgroundCritique
            : defBg;
        out.vibeCritique =
          typeof r.vibeCritique === "string" && r.vibeCritique.trim()
            ? r.vibeCritique
            : defVibe;
        out.finalCritique =
          typeof r.finalCritique === "string" && r.finalCritique.trim()
            ? r.finalCritique
            : "사진의 분위기가 안정적이에요.";
      } else {
        out.figureCritique =
          typeof r.figureCritique === "string" ? r.figureCritique : "";
        out.backgroundCritique =
          typeof r.backgroundCritique === "string" ? r.backgroundCritique : "";
        out.vibeCritique =
          typeof r.vibeCritique === "string" ? r.vibeCritique : "";
        out.finalCritique =
          typeof r.finalCritique === "string" ? r.finalCritique : "";
      }
      return out;
    }

    analysisResult = normalizeAnalysis(analysisResult);

    // 2) 시트 저장은 클라이언트에서 결과 표시 직후 비동기 전송하도록 위임

    return {
      statusCode: 200,
      headers: { "Access-Control-Allow-Origin": "*" },
      body: JSON.stringify({ ok: true, result: analysisResult }),
    };
  } catch (error) {
    console.error("Function Error:", error);
    return {
      statusCode: 500,
      headers: { "Access-Control-Allow-Origin": "*" },
      body: JSON.stringify({ error: error.message }),
    };
  }
};
