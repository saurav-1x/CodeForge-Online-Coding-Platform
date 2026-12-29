
const Submission = require("../models/Submission");
const Problem = require("../models/Problem");
const User = require("../models/User");
const { submitAndWait } = require("../services/judge0Service");

const submitCode = async (req, res) => {
  try {
    const { source_code, language_id, problem_id } = req.body || {};
    const userId = req.user?._id || req.user?.id;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Please login to submit code.",
      });
    }

    if (typeof source_code !== "string" || !source_code.trim()) {
      return res.status(400).json({
        success: false,
        message: "Source code is required.",
      });
    }

    const languages = {
      62: "Java",
      63: "JavaScript",
      71: "Python",
    };

    if (![62, 63, 71, "62", "63", "71"].includes(language_id)) {
      return res.status(400).json({
        success: false,
        message: "Only JavaScript, Python, and Java are supported.",
      });
    }

    if (typeof problem_id !== "string" || !problem_id.trim()) {
      return res.status(400).json({
        success: false,
        message: "Problem identifier is required.",
      });
    }

    const languageId = Number(language_id);

    // Find the actual MongoDB problem document.
    const problem = await Problem.findOne({
      $or: [
        ...(mongooseIsObjectId(problem_id)
          ? [{ _id: problem_id }]
          : []),
        { slug: problem_id },
      ],
    });

    if (!problem) {
      return res.status(404).json({
        success: false,
        message: "Problem not found in database.",
      });
    }

    const testCases = problem.testCases || [];

    if (testCases.length === 0) {
      return res.status(400).json({
        success: false,
        message: "No test cases configured for this problem.",
      });
    }

    const outcomes = await Promise.all(
      testCases.map(async (testCase) => {
        const result = await submitAndWait({
          source_code,
          language_id: languageId,
          stdin: testCase.input || "",
        });
        const executionError =
          result.status?.id !== 3 ||
          Boolean(result.stderr) ||
          Boolean(result.compile_output);
        const actual = (result.stdout || "").trim();
        const passed =
          !executionError &&
          normalizeOutput(actual) === normalizeOutput(testCase.output);

        return { testCase, result, actual, executionError, passed };
      })
    );

    const passedTests = outcomes.filter((outcome) => outcome.passed).length;
    const firstFailure = outcomes.find((outcome) => !outcome.passed);
    const status = firstFailure
      ? firstFailure.executionError
        ? firstFailure.result.status?.description || "Execution Error"
        : "Wrong Answer"
      : "Accepted";
    const errorMessage = firstFailure?.executionError
      ? executionErrorMessage(firstFailure)
      : firstFailure
        ? "Output did not match the expected result."
        : "";
    const testResults = outcomes.map((outcome) => ({
      passed: outcome.passed,
      hidden: Boolean(outcome.testCase.hidden),
      ...(!outcome.testCase.hidden
        ? {
            expected: outcome.testCase.output,
            actual: outcome.actual,
          }
        : {}),
      ...(outcome.executionError
        ? {
            error: executionErrorMessage(outcome),
          }
        : {}),
    }));

    await Submission.create({
      user: userId,
      problem: problem._id,
      language: languages[languageId],
      languageId,
      code: source_code,
      status,
      passedTests,
      totalTests: testCases.length,
      error: errorMessage,
    });

    if (status === "Accepted") {
      await User.findByIdAndUpdate(userId, {
        $addToSet: { solvedProblems: problem._id }
      });
    } else {
      await User.findByIdAndUpdate(userId, {
        $addToSet: { attemptedProblems: problem._id }
      });
    }

    return res.json({
      success: true,
      status,
      passedTests,
      totalTests: testCases.length,
      ...(errorMessage ? { message: errorMessage } : {}),
      testResults,
    });
  } catch (error) {
    console.error("Submission error:", error.response?.data || error.message);

    return res.status(500).json({
      success: false,
      message: "Submission failed.",
    });
  }
};

// Hidden cases may contain diagnostic output derived from their private input.
function executionErrorMessage(outcome) {
  if (outcome.testCase.hidden) {
    return "Execution failed on a hidden test case.";
  }
  return (
    outcome.result.stderr ||
    outcome.result.compile_output ||
    outcome.result.message ||
    outcome.result.status?.description ||
    "Execution did not complete successfully."
  );
}

function normalizeOutput(output) {
  // Ignore formatting outside quoted values, but preserve their contents.
  return String(output)
    .trim()
    .replace(
      /"(?:\\[\s\S]|[^"\\])*"|\s*([,\[\]\{\}:])\s*|\s+/g,
      (token, punctuation) => token.startsWith('"') ? token : punctuation || " "
    );
}

function mongooseIsObjectId(value) {
  return typeof value === "string" && /^[a-f\d]{24}$/i.test(value);
}

const getMySubmissions = async (req, res) => {
  try {
    const userId = req.user?._id || req.user?.id;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Please login to view submissions.",
      });
    }

    const submissions = await Submission.find({ user: userId })
      .populate("problem", "title slug difficulty")
      .sort({ createdAt: -1 });

    return res.json({ success: true, submissions });
  } catch (error) {
    console.error("Fetch submissions error:", error.message);

    return res.status(500).json({
      success: false,
      message: "Could not load submission history.",
    });
  }
};

module.exports = {
  submitCode,
  getMySubmissions,
};