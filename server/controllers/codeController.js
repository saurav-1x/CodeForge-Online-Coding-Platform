const { submitAndWait } = require("../services/judge0Service");

const runCode = async (req, res) => {
  try {
    const {
      source_code,
      language_id,
      stdin
    } = req.body || {};

    if (typeof source_code !== "string" || !source_code.trim()) {
      return res.status(400).json({
        success: false,
        message: "Source code is required"
      });
    }

    if (![62, 63, 71, "62", "63", "71"].includes(language_id)) {
      return res.status(400).json({
        success: false,
        message: "Only JavaScript, Python, and Java are supported"
      });
    }

    if (stdin != null && typeof stdin !== "string") {
      return res.status(400).json({
        success: false,
        message: "Standard input must be a string"
      });
    }

    const languageId = Number(language_id);
    const result = await submitAndWait({
      source_code,
      language_id: languageId,
      stdin: stdin ?? ""
    });

    return res.json({
      success: true,
      result
    });

  } catch (error) {
    console.error("Judge0 Error:", error.response?.data || error.message);

    return res.status(500).json({
      success: false,
      message:
        error.response?.data?.message ||
        "Code execution failed"
    });
  }
};

module.exports = {
  runCode
};