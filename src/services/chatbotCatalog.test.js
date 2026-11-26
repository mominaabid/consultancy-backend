import test from "node:test";
import assert from "node:assert/strict";
import { answerStructuredCatalogQuestion, findCatalogCountry, isCountryListQuestion, isCityListQuestion } from "./chatbotCatalog.js";

const records = [
  { sourceTable: "countries", sourceId: 2, title: "United Kingdom", country: "United Kingdom", code: "GB" },
  { sourceTable: "countries", sourceId: 1, title: "Australia", country: "Australia", code: "AU" },
  { sourceTable: "cities", sourceId: 6, title: "London, United Kingdom", city: "London", country: "United Kingdom" },
  { sourceTable: "cities", sourceId: 9, title: "Edinburgh, United Kingdom", city: "Edinburgh", country: "United Kingdom" },
  { sourceTable: "cities", sourceId: 1, title: "Sydney, Australia", city: "Sydney", country: "Australia" },
];

test("recognizes English, Roman Urdu, and misspelled country-list questions", () => {
  for (const message of [
    "which countries do you support?",
    "ap kin countries k liye service da rha",
    "kon kon se mulk available hain?",
    "tell me available study destinations",
    "ap kin conutrires k liye service da rha",
  ]) assert.equal(isCountryListQuestion(message), true, message);
});

test("resolves UK from the catalog's GB code and lists only supplied active records", () => {
  assert.equal(findCatalogCountry("UK", records)?.title, "United Kingdom");
  assert.match(answerStructuredCatalogQuestion("UK", records).reply, /United Kingdom/);
  const answer = answerStructuredCatalogQuestion("Which countries do you support?", records);
  assert.match(answer.reply, /Available study destinations:[\s\S]*Australia[\s\S]*United Kingdom/);
  assert.doesNotMatch(answer.reply, /Sydney/);
  const grouped = answerStructuredCatalogQuestion("Give me a list of countries and their cities", records);
  assert.match(grouped.reply, /Australia\n- Sydney/);
  assert.match(grouped.reply, /United Kingdom\n- Edinburgh\n- London/);
  assert.equal(grouped.sources.length, 5);
});

test("answers city lookups and city lists from their catalog country relationship", () => {
  assert.equal(isCityListQuestion("Which cities are available in UK?"), true);
  assert.equal(answerStructuredCatalogQuestion("London", records).reply, "London is available in United Kingdom. Would you like to start your application?");
  const answer = answerStructuredCatalogQuestion("Which cities are available in UK?", records);
  assert.match(answer.reply, /These cities are available in United Kingdom:\n\n- Edinburgh\n- London/);
  assert.doesNotMatch(answer.reply, /Edinburgh, United Kingdom/);
  assert.doesNotMatch(answer.reply, /Sydney/);
  assert.match(answerStructuredCatalogQuestion("UK", records).reply, /Available cities:\n- Edinburgh\n- London/);
  assert.match(answerStructuredCatalogQuestion("Which country does London belong to?", records).reply, /London is available in United Kingdom/);
  const grouped = answerStructuredCatalogQuestion("Give me a list of countries and their cities", records);
  assert.match(grouped.reply, /United Kingdom\n- Edinburgh\n- London/);
  assert.doesNotMatch(grouped.reply, /London, United Kingdom/);
});

test("leaves unrelated and unknown country questions to the regular chatbot fallback", () => {
  assert.equal(answerStructuredCatalogQuestion("What are the admission requirements?", records), null);
  assert.equal(answerStructuredCatalogQuestion("Is Narnia available?", records), null);
});

test("keeps short follow-ups concise and reports unsupported country city lists", () => {
  const history = [{ role: "assistant", content: "Yes, United Kingdom is one of the available study destinations. Available cities: London, Edinburgh." }];
  assert.match(answerStructuredCatalogQuestion("more", records, history).reply, /complete active city list/);
  assert.match(answerStructuredCatalogQuestion("yes", records, [{ role: "assistant", content: "Would you like cities listed for United Kingdom?" }]).reply, /These cities are available in United Kingdom:/);
  assert.match(answerStructuredCatalogQuestion("Show cities in Canada", records).reply, /couldn't find that country/);
});

test("deduplicates identical city IDs and normalized names without fuzzy merging", () => {
  const extra = [
    ...records,
    { sourceTable: "cities", sourceId: 9, title: "Edinburgh, United Kingdom", city: " Edinburgh ", country: "United Kingdom" },
    { sourceTable: "cities", sourceId: 10, title: "Londan, United Kingdom", city: "Londan", country: "United Kingdom" },
  ];
  const reply = answerStructuredCatalogQuestion("cities in UK", extra).reply;
  assert.equal((reply.match(/Edinburgh/g) || []).length, 1);
  assert.match(reply, /Londan/);
});
