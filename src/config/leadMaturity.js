export const LEAD_MATURITY_THRESHOLDS = Object.freeze({
  leadCreatedWithinMonths: 3,
  educationCompletedWithinMonths: 6,
  minimumCgpa: 3,
  cgpaScale: 4,
  minimumPercentage: 70,
  englishScores: Object.freeze({
    ielts: 6,
    pte: 50,
    toeflShortScale: 4,
    toeflLongScale: 72,
    toeflShortScaleMaximum: 6,
    toeflLongScaleMaximum: 120,
    duolingo: 110,
  }),
});

const ELIGIBLE_STATUSES = new Set(["contacted", "counseling"]);
const FILTERABLE_STATUSES = new Set(["new", "contacted", "counseling"]);

function subtractCalendarMonths(date, count) {
  const result = new Date(date);
  const targetMonth = result.getMonth() - count;
  const targetYear = result.getFullYear() + Math.floor(targetMonth / 12);
  const normalizedMonth = ((targetMonth % 12) + 12) % 12;
  const lastDay = new Date(targetYear, normalizedMonth + 1, 0).getDate();
  result.setDate(1);
  result.setFullYear(targetYear, normalizedMonth, Math.min(date.getDate(), lastDay));
  return result;
}

function parseStrictNumber(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const text = String(value ?? "").trim();
  return /^\d+(?:\.\d+)?$/.test(text) ? Number(text) : null;
}

export function gradeMeetsMaturityThreshold(rawGrade) {
  const grade = String(rawGrade ?? "").trim();
  if (!grade) return false;

  const percentage = grade.match(/^(\d+(?:\.\d+)?)\s*%$/);
  if (percentage) return Number(percentage[1]) >= LEAD_MATURITY_THRESHOLDS.minimumPercentage;

  const cgpa = grade.match(/^(\d+(?:\.\d+)?)(?:\s*\/\s*4(?:\.0)?)?$/);
  if (!cgpa) return false;
  const value = Number(cgpa[1]);
  return value >= LEAD_MATURITY_THRESHOLDS.minimumCgpa && value <= LEAD_MATURITY_THRESHOLDS.cgpaScale;
}

export function englishScoreMeetsMaturityThreshold(testName, rawScore) {
  const score = parseStrictNumber(rawScore);
  if (score === null) return false;
  const name = String(testName ?? "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
  const thresholds = LEAD_MATURITY_THRESHOLDS.englishScores;
  if (/^ielts(?:$|academic|general)/.test(name)) return score >= thresholds.ielts;
  if (/^pte(?:$|academic|core)/.test(name)) return score >= thresholds.pte;
  if (/^toefl/.test(name)) {
    return score <= thresholds.toeflShortScaleMaximum
      ? score >= thresholds.toeflShortScale
      : score >= thresholds.toeflLongScale && score <= thresholds.toeflLongScaleMaximum;
  }
  if (/^duolingo/.test(name)) return score >= thresholds.duolingo;
  return false;
}

export function getLatestEducation(education = []) {
  if (!Array.isArray(education) || education.length === 0) return null;
  return [...education].sort((left, right) => {
    const yearDifference = Number(right?.year_awarded || 0) - Number(left?.year_awarded || 0);
    if (yearDifference) return yearDifference;
    const monthDifference = Number(right?.completion_month || 0) - Number(left?.completion_month || 0);
    if (monthDifference) return monthDifference;
    return Number(right?.id || 0) - Number(left?.id || 0);
  })[0];
}

export function isLeadMature(lead, education = lead?.education, now = new Date()) {
  const status = String(lead?.status || "").toLowerCase();
  if (!ELIGIBLE_STATUSES.has(status)) return false;

  const createdAt = new Date(lead?.created_at);
  if (!lead?.created_at || Number.isNaN(createdAt.getTime())) return false;
  const createdCutoff = subtractCalendarMonths(now, LEAD_MATURITY_THRESHOLDS.leadCreatedWithinMonths);
  if (createdAt < createdCutoff || createdAt > now) return false;

  const latest = getLatestEducation(education);
  const year = Number(latest?.year_awarded);
  const month = Number(latest?.completion_month);
  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) return false;
  const currentMonthIndex = now.getFullYear() * 12 + now.getMonth();
  const completedMonthIndex = year * 12 + month - 1;
  const earliestMonthIndex = currentMonthIndex - LEAD_MATURITY_THRESHOLDS.educationCompletedWithinMonths;
  if (completedMonthIndex < earliestMonthIndex || completedMonthIndex > currentMonthIndex) return false;

  return gradeMeetsMaturityThreshold(latest?.grades_cgpa)
    && englishScoreMeetsMaturityThreshold(lead?.english_test_name, lead?.english_test_overall_score);
}

export function isMaturityFilterStatus(status) {
  return FILTERABLE_STATUSES.has(String(status || "").toLowerCase());
}

export function maturitySqlPredicate(leadAlias = "l", educationAlias = "maturity_education", testAlias = "english_test") {
  const thresholds = LEAD_MATURITY_THRESHOLDS;
  const grade = `TRIM(${educationAlias}.grades_cgpa)`;
  const score = `${leadAlias}.english_test_overall_score`;
  const test = `LOWER(REPLACE(REPLACE(REPLACE(${testAlias}.name, ' ', ''), '-', ''), '_', ''))`;
  return `(
    ${leadAlias}.status IN ('contacted', 'counseling')
    AND ${leadAlias}.created_at >= DATE_SUB(CURRENT_TIMESTAMP, INTERVAL ${thresholds.leadCreatedWithinMonths} MONTH)
    AND ${leadAlias}.created_at <= CURRENT_TIMESTAMP
    AND ${educationAlias}.year_awarded IS NOT NULL
    AND ${educationAlias}.completion_month BETWEEN 1 AND 12
    AND (
      ${educationAlias}.year_awarded > YEAR(DATE_SUB(CURRENT_DATE, INTERVAL ${thresholds.educationCompletedWithinMonths} MONTH))
      OR (${educationAlias}.year_awarded = YEAR(DATE_SUB(CURRENT_DATE, INTERVAL ${thresholds.educationCompletedWithinMonths} MONTH))
        AND ${educationAlias}.completion_month >= MONTH(DATE_SUB(CURRENT_DATE, INTERVAL ${thresholds.educationCompletedWithinMonths} MONTH)))
    )
    AND (
      ${educationAlias}.year_awarded < YEAR(CURRENT_DATE)
      OR (${educationAlias}.year_awarded = YEAR(CURRENT_DATE) AND ${educationAlias}.completion_month <= MONTH(CURRENT_DATE))
    )
    AND (
      (${grade} REGEXP '^[0-9]+([.][0-9]+)?[[:space:]]*%$'
        AND CAST(${grade} AS DECIMAL(7,2)) >= ${thresholds.minimumPercentage})
      OR (${grade} REGEXP '^[0-9]+([.][0-9]+)?([[:space:]]*/[[:space:]]*4([.]0)?)?$'
        AND CAST(${grade} AS DECIMAL(7,2)) >= ${thresholds.minimumCgpa}
        AND CAST(${grade} AS DECIMAL(7,2)) <= ${thresholds.cgpaScale})
    )
    AND ${score} IS NOT NULL
    AND (
      (${test} LIKE 'ielts%' AND ${score} >= ${thresholds.englishScores.ielts})
      OR (${test} LIKE 'pte%' AND ${score} >= ${thresholds.englishScores.pte})
      OR (${test} LIKE 'toefl%' AND (
        (${score} BETWEEN ${thresholds.englishScores.toeflShortScale} AND ${thresholds.englishScores.toeflShortScaleMaximum})
        OR (${score} BETWEEN ${thresholds.englishScores.toeflLongScale} AND ${thresholds.englishScores.toeflLongScaleMaximum})
      ))
      OR (${test} LIKE 'duolingo%' AND ${score} >= ${thresholds.englishScores.duolingo})
    )
  )`;
}
