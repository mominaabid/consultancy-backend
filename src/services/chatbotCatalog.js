const normalize = (value) => String(value ?? "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").replace(/\s+/g, " ").trim();
const words = (value) => normalize(value).split(" ").filter(Boolean);
const hasPhrase = (text, phrase) => ` ${normalize(text)} `.includes(` ${normalize(phrase)} `);

function editDistance(left, right) {
  const row = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i += 1) {
    let diagonal = row[0]; row[0] = i;
    for (let j = 1; j <= right.length; j += 1) {
      const prior = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, diagonal + (left[i - 1] === right[j - 1] ? 0 : 1));
      diagonal = prior;
    }
  }
  return row[right.length];
}

function countryAliases(country) {
  const aliases = [country.title, country.country, country.code, country.countryCode].filter(Boolean).map(normalize);
  const code = String(country.code || country.countryCode || "").toUpperCase();
  if (code === "GB") aliases.push("uk", "u k");
  return [...new Set(aliases.filter(Boolean))];
}

export function findCatalogCountry(message, countries = []) {
  const text = normalize(message);
  return [...countries].sort((a, b) => normalize(b.title || b.country).length - normalize(a.title || a.country).length)
    .find((country) => countryAliases(country).some((alias) => hasPhrase(text, alias))) || null;
}

export function isCountryListQuestion(message) {
  const text = normalize(message);
  const countryTopic = /\b(country|countries|destinations|mulk)\b/.test(text)
    || words(text).some((word) => word.length >= 8 && editDistance(word, 'countries') <= 3);
  return /\b(countries|destinations|mulk)\b/.test(text)
    || /\b(which|what|tell|list|show|support|offer|kin|kon|batao|btao)\b/.test(text) && countryTopic;
}

export function isCityListQuestion(message) {
  const text = normalize(message);
  return /\b(city|cities|shehr|shehar|shehron)\b/.test(text)
    && /\b(which|what|available|list|show|in|for|kon|batao|btao|all)\b/.test(text);
}

function findCatalogCity(message, cities = []) {
  const text = normalize(message);
  return [...cities].sort((a, b) => normalize(b.city || b.title).length - normalize(a.city || a.title).length)
    .find((city) => hasPhrase(text, city.city || city.title?.split(",")[0])) || null;
}

function uniqueRecords(records, sourceTable, nameOf) {
  const byId = new Map();
  for (const record of records.filter((item) => item.sourceTable === sourceTable)) {
    const id = record.sourceId == null ? null : String(record.sourceId);
    const idKey = id ? `${sourceTable}:${id}` : `${sourceTable}:name:${normalize(nameOf(record))}`;
    if (!byId.has(idKey)) byId.set(idKey, record);
  }
  const byName = new Map();
  for (const record of byId.values()) {
    const key = normalize(nameOf(record));
    if (key && !byName.has(key)) byName.set(key, record);
  }
  return [...byName.values()];
}

function source(record, title = record.title) {
  return { title, sourceId: String(record.sourceId), sourceTable: record.sourceTable };
}

const sortedUnique = (values) => [...new Map(values.map((value) => [normalize(value), value])).values()]
  .sort((a, b) => normalize(a).localeCompare(normalize(b)));

function citiesFor(country, cities) {
  return uniqueRecords(cities.filter((city) => normalize(city.country) === normalize(country.title)), "cities", (city) => city.city || city.title?.split(",")[0])
    .sort((a, b) => normalize(a.city || a.title).localeCompare(normalize(b.city || b.title)));
}

function cityNames(country, cities) {
  return citiesFor(country, cities).map((city) => city.city || city.title?.split(",")[0]).filter(Boolean);
}

export function answerStructuredCatalogQuestion(message, records = [], history = []) {
  const countries = uniqueRecords(records, "countries", (entry) => entry.title || entry.country);
  const cities = uniqueRecords(records, "cities", (entry) => entry.city || entry.title?.split(",")[0]);
  const text = normalize(message);
  const country = findCatalogCountry(message, countries);
  const city = findCatalogCity(message, cities);
  const sourcesForCountry = (entry) => [source(entry), ...cities.filter((row) => normalize(row.country) === normalize(entry.title)).map((row) => source(row))];

  if (isCityListQuestion(message) && (!isCountryListQuestion(message) || country)) {
    if (!country) {
      return { reply: "I couldn't find that country in the active study destination catalog. Tell me the country name and I can check its cities.", sources: [] };
    }
    const names = cityNames(country, cities);
    return {
      reply: names.length
        ? `These cities are available in ${country.title}:\n\n${names.map((name) => `- ${name}`).join("\n")}`
        : `I couldn't find any active city records for ${country.title} in the current catalog.`,
      sources: sourcesForCountry(country),
    };
  }

  if (isCountryListQuestion(message) && !city) {
    const available = uniqueRecords(records, "countries", (entry) => entry.title || entry.country)
      .sort((a, b) => normalize(a.title).localeCompare(normalize(b.title)));
    const wantsCities = /\b(city|cities|shehr|shehar|shehron)\b/.test(text);
    const grouped = available.map((entry) => {
      const names = cityNames(entry, cities);
      return `${entry.title}${names.length ? `\n${names.map((name) => `- ${name}`).join("\n")}` : "\n- No active cities listed"}`;
    });
    return {
      reply: available.length
        ? wantsCities
          ? `Active study destinations and their catalog cities:\n\n${grouped.join("\n\n")}`
          : `Available study destinations:\n${available.map((entry) => `- ${entry.title}`).join("\n")}`
        : "I couldn't find any active study destinations in the current catalog.",
      sources: wantsCities ? [...available.map((entry) => source(entry)), ...cities.map((entry) => source(entry))] : available.map((entry) => source(entry)),
    };
  }

  if (country && (text === normalize(country.title) || countryAliases(country).includes(text)
    || /\b(available|support|offer|study|apply|admission|destination|country|mulk|hai|h|kya)\b/.test(text))) {
    const names = cityNames(country, cities);
    return {
      reply: `Yes, ${country.title} is one of the available study destinations.${names.length ? `\n\nAvailable cities:\n${names.map((name) => `- ${name}`).join("\n")}` : ""}`,
      sources: sourcesForCountry(country),
    };
  }

  if (city && (words(message).length === 1 || /\b(city|cities|where|located|available|which country|belong|country does)\b/.test(text))) {
    const cityCountry = countries.find((entry) => normalize(entry.title) === normalize(city.country));
    const cityName = city.city || city.title?.split(",")[0];
    return {
      reply: `${cityName} is available in ${city.country}. Would you like to start your application?`,
      sources: [source(city)],
      actions: [{ type: "apply", label: "Apply Now", context: { country: city.country, countryId: cityCountry?.sourceId || "", preferredCity: cityName, preferredCityId: city.sourceId } }],
    };
  }

  // Short follow-ups inherit the last explicit country/city topic, but do not
  // replay a long answer already shown to the user.
  if (/^(yes|yeah|yep|ok|okay|more|aur|mazeed|jee|ji)$/.test(text)) {
    const priorReplies = history.slice(-6).filter((turn) => ["bot", "assistant", "model"].includes(turn.role)).map((turn) => turn.content || "");
    const priorText = priorReplies.join(" ");
    const priorCountry = findCatalogCountry(priorText, countries);
    const lastReply = normalize(priorReplies.at(-1) || "");
    if (priorCountry && /^(yes|yeah|yep|ok|okay|jee|ji)$/.test(text) && /would you like.*cities/.test(lastReply)) {
      const names = cityNames(priorCountry, cities);
      return { reply: names.length ? `These cities are available in ${priorCountry.title}:\n\n${names.map((name) => `- ${name}`).join("\n")}` : `I couldn't find any active city records for ${priorCountry.title}.`, sources: [] };
    }
    if (priorCountry && (text === "more" || /available cities|cities in/.test(lastReply))) {
      return { reply: `That is the complete active city list I have for ${priorCountry.title}.`, sources: [] };
    }
    if (priorCountry) return { reply: `Would you like the cities listed for ${priorCountry.title}?`, sources: [source(priorCountry)] };
  }

  // A plain city name is a lookup; an exact country was handled above.
  if (city && words(message).length <= 3) return { reply: `${city.city || city.title?.split(",")[0]} is listed in ${city.country}.`, sources: [source(city)] };
  return null;
}
