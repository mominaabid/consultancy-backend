const STOP_WORDS = new Set(["the", "a", "an", "to", "for", "in", "at", "is", "are", "was", "were", "what", "where", "when", "who", "does", "do", "can", "could", "would", "should", "tell", "me", "about", "please", "and", "or", "of", "with", "my", "your", "i", "we", "you", "it", "there", "this", "that", "how", "much", "help", "university", "universities", "college", "colleges"]);

export function normalizeChatText(value) {
  return String(value ?? "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^\p{L}\p{N}+.-]+/gu, " ").replace(/\s+/g, " ").trim();
}

function terms(value) {
  return [...new Set(normalizeChatText(value).split(" ").map((word) => word.replace(/^[.+-]+|[.+-]+$/g, "")).filter((word) => word.length > 1 && !STOP_WORDS.has(word)))];
}

export function detectApplicationIntent(message) {
  const text = normalizeChatText(message);
  const englishFirstPerson = /\b(?:i|we)\s+(?:really\s+)?(?:want|would like|need|plan|hope|wish|am looking)\s+(?:to\s+)?(?:apply|enroll|enrol|be admitted|get admission|take admission|speak|talk|connect|get guidance|receive guidance)\b/.test(text);
  const englishAdmissionNeed = /\b(?:i|we)\s+(?:need|want|would like)\s+(?:admission|a counselor|a counsellor|an education consultant|an admissions consultant|admission guidance|application help)\b/.test(text);
  const englishContact = /\b(?:please\s+)?(?:can|could|would)\s+(?:someone|you|an advisor|a counsellor|a counselor)\s+(?:please\s+)?(?:contact|call|reach|speak|connect)\s+(?:me|us)\b|\b(?:contact|call|reach out to)\s+me\s+(?:about|regarding|for)\s+(?:my\s+)?(?:admission|application|study abroad)\b|\b(?:arrange|book|schedule)\s+(?:a\s+)?(?:counselor|counsellor|consultant|advisor)?\s*(?:call|consultation)\b/.test(text);
  const romanUrdu = /\b(?:mujhe|main|mai|ma|hum)\b.{0,90}\b(?:apply|admission|dakhla|counsel(?:ing)?|consultant|guidance|rahnamai|guide)\b.{0,90}\b(?:karna|krna|lena|len|chahiye|chahye|chahta|chahti|chahte|hai|h|dein|dijiye)\b/.test(text)
    || /\b(?:apply|admission|dakhla)\s+(?:karna|krna|lena)\s+(?:hai|h|chahta|chahti|chahte)\b/.test(text)
    || /\bmujhe\b.{0,50}\b(?:admission|dakhla|apply)\b.{0,50}\b(?:guidance|guide|counseling|counselling|chahiye|chahye)\b/.test(text);
  const urduScript = /(?:مجھے|میں|ہم).{0,50}(?:داخلہ|درخواست|اپلائی|رہنمائی).{0,60}(?:چاہیے|چاہتا|چاہتی|چاہتے|لینا|کرنا|کریں|ہے)|(?:داخلہ|درخواست|اپلائی).{0,60}(?:چاہیے|چاہتا|چاہتی|چاہتے|لینا|کرنا)|(?:رابطہ|کاؤنسلر|مشیر).{0,50}(?:کریں|کرائیں|چاہیے)/u.test(String(message ?? ""));
  return englishFirstPerson || englishAdmissionNeed || englishContact || romanUrdu || urduScript;
}

export function rankRelevantMatches(query, matches = [], limit = 5) {
  const queryTerms = terms(query);
  if (!queryTerms.length) return [];
  return matches.map((match) => {
    const metadata = match.metadata || {};
    const titleTerms = new Set(terms(metadata.title));
    const bodyTerms = new Set(terms(metadata.content));
    const titleHits = queryTerms.filter((word) => titleTerms.has(word)).length;
    const bodyHits = queryTerms.filter((word) => bodyTerms.has(word)).length;
    const overlap = titleHits + bodyHits;
    const relevance = (titleHits * 2 + bodyHits) / (queryTerms.length * 2);
    return { ...match, relevance, titleHits, overlap };
  }).filter((match) => match.metadata?.content && (match.titleHits > 0 || match.overlap >= 2))
    .sort((a, b) => b.relevance - a.relevance || Number(b.score || 0) - Number(a.score || 0))
    .slice(0, limit);
}

function includesPhrase(text, phrase) {
  return ` ${text} `.includes(` ${phrase} `);
}

function findCatalogMatch(records, sourceTable, text, aliases = {}) {
  const candidates = records.filter((record) => record.sourceTable === sourceTable)
    .sort((a, b) => String(b.title).length - String(a.title).length);
  for (const record of candidates) {
    const title = normalizeChatText(record.title);
    const match = includesPhrase(text, title)
      || (sourceTable === "cities" && record.city && includesPhrase(text, normalizeChatText(record.city)))
      || Object.entries(aliases).some(([alias, canonical]) => normalizeChatText(canonical) === title && includesPhrase(text, normalizeChatText(alias)));
    if (match) return record;
    if (sourceTable === "universities") {
      const name = title.replace(/^the\s+/, "").replace(/\b(university|universities|college|of)\b/g, " ").replace(/\s+/g, " ").trim();
      if (name.length >= 5 && includesPhrase(text, name)) return record;
    }
  }
  return null;
}

function extractStudyLevel(text) {
  if (/\b(phd|ph d|doctorate|doctoral)\b/.test(text)) return "PhD";
  if (/\b(master'?s|master s|masters|postgraduate|ms|msc|mba)\b/.test(text)) return "Master's";
  if (/\b(bachelor'?s|bachelor s|bachelors|undergraduate|undergrad|bs|bsc|ba)\b/.test(text)) return "Bachelor's";
  if (/\b(foundation|pathway)\b/.test(text)) return "Foundation";
  if (/\b(diploma|associate degree)\b/.test(text)) return "Diploma";
  return "";
}

function extractProgram(text) {
  const patterns = [
    /\b(?:master['’]?s|masters|bachelor['’]?s|bachelors|phd|doctorate|degree)\s+(?:in|of)\s+([\p{L}][\p{L}\p{N}&.+ -]{1,55})/iu,
    /\b(?:program(?:me)?|course|major)\s+(?:in|of|:)?\s+([\p{L}][\p{L}\p{N}&.+ -]{1,55})/u,
    /\b(?:study|studying)\s+([\p{L}][\p{L}\p{N}&.+ -]{1,55})/u,
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match?.[1]) {
      const value = match[1].replace(/\b(?:at|in|to|for)\s+(?:the\s+)?(?:uk|usa|united kingdom|united states|canada|australia|cambridge|oxford)\b.*$/i, "").replace(/[.,!?;]+$/, "").trim();
      if (value.length >= 2) return value.replace(/\b\w/g, (character) => character.toUpperCase());
    }
  }
  return "";
}

export function extractLeadContext({ message, history = [], records = [] }) {
  const userText = [...history.filter((item) => item?.role === "user").map((item) => item.content), message].join(" ");
  const text = normalizeChatText(userText);
  const aliases = { uk: "United Kingdom", britain: "United Kingdom", england: "United Kingdom", usa: "United States", us: "United States", america: "United States" };
  const university = findCatalogMatch(records, "universities", text);
  const city = findCatalogMatch(records, "cities", text);
  const country = findCatalogMatch(records, "countries", text, aliases);
  const unmatchedDestination = !country && !city && !university ? userText.match(/\b(?:apply|study|admission|university)\b.{0,25}\b(?:in|to|for)\s+([\p{L}][\p{L}\s-]{1,35}?)(?:[.,!?]|$)/iu)?.[1]?.trim() : "";
  const countryName = university?.country || city?.country || country?.country || country?.title || (unmatchedDestination ? "Other" : "");
  const countryRecord = records.find((record) => record.sourceTable === "countries" && (record.title === countryName || record.country === countryName));
  const cityName = university?.city || city?.city || city?.title?.split(",")[0]?.trim() || "";
  const profile = extractStudentProfile({ message, history });
  const lastAssistant = String([...history].reverse().find((item) => ["assistant", "bot", "model"].includes(item?.role))?.content || "").toLowerCase();
  const confirmedStudyLevel = /^(yes|yeah|yep|correct|that is right|haan|han|jee|ji)$/.test(normalizeChatText(message)) && /bachelor/.test(lastAssistant) ? "Bachelor's" : profile.studyLevel;
  return {
    country: countryName,
    countryId: countryRecord?.sourceId || "",
    otherCountry: unmatchedDestination || "",
    city: cityName,
    preferredCity: cityName,
    preferredCityId: city?.sourceId || "",
    university: university?.university || "",
    program: profile.program || extractProgram(userText),
    studyLevel: confirmedStudyLevel,
    degree: profile.qualification,
    gradesCgpa: profile.percentage ? `${profile.percentage}%` : profile.cgpa,
    yearAwarded: profile.completionYear,
    englishTest: profile.englishTest || (/(?:not|haven't|have not|didn't) taken (?:the )?(?:ielts|toefl|pte)/.test(text) ? "Not yet taken" : ""),
    englishScore: profile.englishScore,
    extraInfo: [profile.qualification, profile.percentage && `${profile.percentage}%`, profile.cgpa && `${profile.cgpa} CGPA`, profile.budget && `Budget: ${profile.budget}`, profile.englishTest && `${profile.englishTest}${profile.englishScore ? `: ${profile.englishScore}` : ""}`].filter(Boolean).join("; "),
    enquiryType: "Admission/Application",
    originalEnquiry: String(message || "").trim().slice(0, 2000),
  };
}

export function extractStudentProfile({ message, history = [] }) {
  const userTurns = [...history.filter((item) => item?.role === "user").map((item) => item.content), message].join(" ");
  const text = normalizeChatText(userTurns);
  const qualification = /\b(fsc|f\.sc|ics|i\.cs|fa|i\.com|intermediate|a levels?)\b/.test(text) ? "Intermediate / A-Levels"
    : /\bmatric(?:ulation)?|secondary school\b/.test(text) ? "Matriculation"
      : /\b(bachelor'?s?|bachelors?|undergraduate|graduation)\b/.test(text) ? "Bachelor's"
        : /\b(master'?s?|masters?|postgraduate)\b/.test(text) ? "Master's" : "";
  const percent = text.match(/\b(\d{1,3}(?:\.\d+)?)\s*(?:%|percent|per cent|percentage|marks)\b/);
  const cgpa = text.match(/\b(?:cgpa|gpa)\s*(?:of|is|:)?\s*(\d(?:\.\d{1,2})?)\b|\b(\d(?:\.\d{1,2})?)\s*(?:cgpa|gpa)\b/);
  const year = text.match(/\b(?:completed|graduated|passed|finished)(?:\s+in)?\s+(19\d{2}|20\d{2})\b/);
  const budget = text.match(/\b(?:budget|afford|spend)\b.{0,30}\b(?:rs\.?|pkr|usd|gbp|eur|aud|cad)?\s*([\d,]+(?:\.\d+)?)\s*(k|thousand|lakh|lac|million)?\b/i);
  const englishTest = text.match(/\b(ielts|toefl|pte|duolingo)\b(?:\s*(?:score|of|is|:)?\s*(\d+(?:\.\d+)?))?/);
  const course = text.match(/\b(?:computer science|computer sciences|software engineering|business|engineering|medicine|nursing|law|artificial intelligence|data science)\b/i)
    || userTurns.match(/\b(?:study|studying)\s+([\p{L}][\p{L}\s&.+-]{1,45}?)(?:\s+(?:abroad|overseas|in|at|for)\b|[.,!?]|$)/iu)
    || userTurns.match(/\b([\p{L}][\p{L}\s&.+-]{1,45}?)\s+(?:karna|krna|parhna|parhni)\s+(?:chahta|chahti|chahtay|hai|h|he)\b/iu);
  const studyLevel = extractStudyLevel(text);
  const asksOptions = /\b(which country|what countries|countries can i|suitable|recommend|best country|options|explore|apply to which)\b/.test(text) || /\b(konsi country|kis country|kon se mulk|konsi mulk|apply kar[o|u]n)\b/.test(text);
  const hasProfileQuestion = Boolean(qualification || percent || cgpa || englishTest || course || asksOptions || /\b(budget|fees|afford)\b/.test(text));
  return {
    qualification, percentage: percent?.[1] || "", cgpa: cgpa?.[1] || cgpa?.[2] || "", completionYear: year?.[1] || "",
    studyLevel, program: (course?.[1] || course?.[0] || "").trim().replace(/\b\w/g, (character) => character.toUpperCase()), budget: budget?.[0] || "", englishTest: englishTest?.[1]?.toUpperCase() || "",
    englishScore: englishTest?.[2] || "", hasProfileQuestion, asksOptions,
  };
}

export function isApplicationHelpQuestion(message) {
  const text = normalizeChatText(message);
  return /\b(?:does|do|can)\s+educatia\s+(?:help|support|assist)\b.{0,60}\b(?:applications?|admissions?|apply)\b|\b(?:can|could)\s+(?:you|your team)\s+(?:help|assist|support)\s+me\s+(?:with|in)\s+(?:an?\s+)?(?:applications?|admissions?|applying)\b|\b(?:application|admission)\s+(?:help|support|assistance)\b/.test(text)
    && !detectApplicationIntent(message);
}
