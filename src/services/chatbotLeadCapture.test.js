import test from "node:test";
import assert from "node:assert/strict";
import { detectApplicationIntent, extractLeadContext, extractStudentProfile, isApplicationHelpQuestion, rankRelevantMatches } from "./chatbotLeadCapture.js";

test("detects clear application intent in English and Roman Urdu", () => {
  for (const message of [
    "I want to apply to the UK",
    "Can someone contact me regarding my admission?",
    "Mujhe Cambridge mein admission lena hai",
    "Ma University of Cambridge k liye apply krna h",
    "I want to apply for UK",
    "Ma UK k liye apply krna chahta hun",
    "I want admission in Cambridge",
    "Mujhe Canada ke liye apply karna hai",
    "Please arrange a counselor call",
    "\u0645\u062c\u06be\u06d2 \u062f\u0627\u062e\u0644\u06c1 \u06a9\u06d2 \u0644\u06cc\u06d2 \u0631\u06c1\u0646\u0645\u0627\u0626\u06cc \u0686\u0627\u06c1\u06cc\u06d2",
  ]) assert.equal(detectApplicationIntent(message), true, message);
  assert.equal(detectApplicationIntent("I want to study Computer Science abroad"), false);
});

test("does not capture general university questions or an application-help availability question", () => {
  assert.equal(detectApplicationIntent("What is the University of Cambridge?"), false);
  assert.equal(detectApplicationIntent("What is the UK?"), false);
  assert.equal(detectApplicationIntent("Which countries do you support?"), false);
  assert.equal(detectApplicationIntent("Is UK available?"), false);
  assert.equal(detectApplicationIntent("Does Educatia help with UK applications?"), false);
  assert.equal(isApplicationHelpQuestion("Does Educatia help with UK applications?"), true);
});

test("extracts known study context from the user message and catalog", () => {
  const records = [
    { sourceTable: "universities", sourceId: 10, title: "University of Cambridge", university: "University of Cambridge", city: "Cambridge", country: "United Kingdom" },
    { sourceTable: "cities", sourceId: 20, title: "Cambridge, United Kingdom", city: "Cambridge", country: "United Kingdom" },
    { sourceTable: "countries", sourceId: 2, title: "United Kingdom", country: "United Kingdom" },
  ];
  const context = extractLeadContext({ message: "I want to apply for a Master's in Computer Science at Cambridge", records });
  assert.equal(context.university, "University of Cambridge");
  assert.equal(context.city, "Cambridge");
  assert.equal(context.country, "United Kingdom");
  assert.equal(context.countryId, 2);
  assert.equal(context.preferredCityId, 20);
  assert.equal(context.studyLevel, "Master's");
  assert.equal(context.program, "Computer Science");
  assert.equal(context.originalEnquiry, "I want to apply for a Master's in Computer Science at Cambridge");
});

test("retrieval filtering excludes unrelated source records", () => {
  const matches = [
    { score: 0.91, metadata: { title: "University of Leeds", content: "University located in Leeds, United Kingdom." } },
    { score: 0.88, metadata: { title: "University of Toronto", content: "University located in Toronto, Canada." } },
  ];
  assert.deepEqual(rankRelevantMatches("Where is Leeds?", matches).map(({ metadata }) => metadata.title), ["University of Leeds"]);
});

test("retrieval tokenization ignores sentence punctuation at the ends of catalog words", () => {
  const matches = [{ score: 0.69, metadata: { title: "University of Manchester", content: "University: University of Manchester. City: Manchester. Country: United Kingdom." } }];
  assert.deepEqual(rankRelevantMatches("Tell me about the University of Manchester.", matches).map(({ metadata }) => metadata.title), ["University of Manchester"]);
});

test("extracts student profile details across follow-up turns without inventing missing fields", () => {
  const profile = extractStudentProfile({ message: "Mera FSc mein 90% marks hain, main kis country mein apply karun?" });
  assert.equal(profile.qualification, "Intermediate / A-Levels");
  assert.equal(profile.percentage, "90");
  assert.equal(profile.asksOptions, true);
  assert.equal(profile.completionYear, "");
  const followUp = extractStudentProfile({ message: "Computer Science", history: [{ role: "user", content: "I have a Bachelor's degree with 3.5 CGPA" }] });
  assert.equal(followUp.qualification, "Bachelor's");
  assert.equal(followUp.cgpa, "3.5");
});
