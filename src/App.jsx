import React, { useState, useCallback } from 'react';
import './App.css';
// Mandatory global variables for Firebase (kept for consistency)
const appId = typeof __app_id !== 'undefined' ? __app_id : 'default-app-id';
const firebaseConfig = typeof __firebase_config !== 'undefined' ? JSON.parse(__firebase_config) : {};
const initialAuthToken = typeof __initial_auth_token !== 'undefined' ? __initial_auth_token : '';

// Define the structured output format (JSON Schema) for the interview questions
const RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    "jobTitle": { "type": "STRING", "description": "The target job title the questions are tailored for." },
    "questions": {
      "type": "ARRAY",
      "description": "A list of tailored interview questions categorized by topic.",
      "items": {
        type: "OBJECT",
        properties: {
          "category": { "type": "STRING", "description": "e.g., Technical, Behavioral, Project Deep Dive, AI/ML." },
          "question": { "type": "STRING", "description": "The specific interview question tailored to the resume content." },
          "hint": { "type": "STRING", "description": "A brief hint or suggested key point for answering the question." }
        },
        "propertyOrdering": ["category", "question", "hint"]
      }
    }
  },
  "required": ["jobTitle", "questions"]
};

// --- Helper Functions for API Call and Exponential Backoff ---

/**
 * Converts the raw Gemini API response text (JSON string) into a structured JavaScript object.
 */
const safeParseJson = (jsonText, jobTitle) => {
  try {
    // First, try to clean and parse as JSON
    const cleanedText = jsonText.replace(/```json\s*|```/g, '').trim();

    // If it starts with { or [, it's probably JSON
    if (cleanedText.startsWith('{') || cleanedText.startsWith('[')) {
      return JSON.parse(cleanedText);
    }

    // If it's text, it means Gemini ignored our JSON request
    console.warn("Gemini returned text instead of JSON:", cleanedText.substring(0, 100));

    // Fallback: Create a mock response so we can at least see the AI's output
    return {
      jobTitle: jobTitle,
      questions: [
        {
          category: "General",
          question: "AI Response (JSON format failed): " + cleanedText.substring(0, 200) + "...",
          hint: "The AI returned text instead of structured JSON. Check the console for full response."
        }
      ]
    };

  } catch (error) {
    console.error("Failed to parse JSON response:", error);
    console.log("Raw response that failed:", jsonText);
    return null;
  }
};

const callGeminiApi = async (fileData, jobTitle, experienceLevel) => {
  // Read API key from the local environment variable defined in .env
  let API_KEY = '';
  // Use a defensive check to avoid warnings in strict non-Vite environments
  // This code will properly resolve API_KEY in your local Vite setup.
  if (typeof window !== 'undefined' && typeof window.VITE_GEMINI_API_KEY !== 'undefined') {
    // Fallback for environments that might expose env vars globally
    API_KEY = window.VITE_GEMINI_API_KEY;
  } else if (typeof import.meta !== 'undefined' && import.meta.env && import.meta.env.VITE_GEMINI_API_KEY) {
    // Standard Vite check (This is what will run in your local VS Code setup)
    API_KEY = import.meta.env.VITE_GEMINI_API_KEY;
  }

  const apiUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-preview-09-2025:generateContent?key=${API_KEY}`;
  console.log(apiUrl);

  if (!API_KEY) {
    throw new Error("API Key missing. Please ensure VITE_GEMINI_API_KEY is set in your .env file or is provided by the execution environment.");
  }

  // The System Prompt now includes the experience level for difficulty control
  const systemPrompt = `You are a world-class technical interviewer. Analyze the resume for ${jobTitle} role and generate exactly 10 interview questions for a ${experienceLevel} candidate.

CRITICAL: You MUST return ONLY valid JSON in this exact format:
{
  "jobTitle": "${jobTitle}",
  "questions": [
    {
      "category": "Technical Deep Dive",
      "question": "Question text here?",
      "hint": "Brief hint here."
    }
  ]
}

Categories to use: "Technical Deep Dive", "Behavioral", "Project Deep Dive", "AI/ML", "System Design"

Return ONLY the JSON, no other text, no explanations, no markdown formatting.`;
  const userQuery = `Analyze this resume and generate interview questions in the required JSON format.`;

  // Define the multimodal content parts (text query + inline file data)
  const contents = [
    {
      parts: [
        { text: userQuery },
        {
          inlineData: {
            mimeType: fileData.mimeType,
            data: fileData.base64
          }
        }
      ]
    }
  ];

  const payload = {
    contents: contents,
    systemInstruction: {
      parts: [{ text: systemPrompt }]
    },

    // Crucial for the project's success: forcing structured JSON output
    // generationConfig: {
    //   responseMimeType: "application/json",
    //   responseSchema: RESPONSE_SCHEMA
    // },
  };

  const MAX_RETRIES = 5;
  for (let i = 0; i < MAX_RETRIES; i++) {
    try {
      console.log("Making API call to:", apiUrl)
      const response = await fetch(apiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });

      if (!response.ok) {
        // Specific error handling for 400 (Bad Request - often payload/file issue)
        if (response.status === 400) {
          const errorBody = await response.json();
          console.error("400 Error details:", errorBody);
          console.error("File details sent:", {
            mimeType: fileData.mimeType,
            base64Length: fileData.base64?.length,
            hasBase64: !!fileData.base64
          });
          // Provide a user-friendly suggestion for the most likely cause (file content/type)
          throw new Error("Bad Request (Status 400). The resume file might be malformed or the MIME type is unsupported by the model. Please try a simple PDF file.");
        }
        // Specific error handling for 401/403 (Authorization issues)
        if (response.status === 401 || response.status === 403) {
          throw new Error(`Authorization failed (Status ${response.status}). Please check your Gemini API key.`);
        }
        throw new Error(`HTTP error! status: ${response.status}`);
      }

      const result = await response.json();

      const jsonText = result.candidates?.[0]?.content?.parts?.[0]?.text;
      if (jsonText) {
        return safeParseJson(jsonText, jobTitle);
      }
      throw new Error("AI response format was invalid or empty.");

    } catch (error) {
      if (i < MAX_RETRIES - 1) {
        const delay = Math.pow(2, i) * 1000;
        await new Promise(resolve => setTimeout(resolve, delay));
      } else {
        console.error("Gemini API call failed after multiple retries:", error);
        throw new Error(error.message || "Could not connect to the AI service. Please check your network or API status.");
      }
    }
  }
};

// --- React Component ---

const App = () => {
  // State for file handling
  const [selectedFile, setSelectedFile] = useState(null);
  const [base64Data, setBase64Data] = useState(null);
  const [jobTitle, setJobTitle] = useState('');
  // State for difficulty/experience control
  const [experienceLevel, setExperienceLevel] = useState('Fresher (0-1 Year)');

  const [questions, setQuestions] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);

  // Function to handle file selection and Base64 conversion
  const handleFileChange = (e) => {
    setError(null);
    const file = e.target.files[0];
    if (file) {
      // Strict check to prefer PDF
      if (file.type === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
        // Allow DOCX but give a warning as it is less reliable
        setError("Warning: DOCX files can sometimes cause errors due to complex internal structure. PDF is highly recommended.");
      } else if (file.type !== 'application/pdf') {
        setError("Please upload a PDF (.pdf) file. DOCX support is experimental.");
        setSelectedFile(null);
        setBase64Data(null);
        return;
      }

      setSelectedFile(file);

      // Convert file to Base64
      const reader = new FileReader();
      reader.onload = (event) => {
        // Remove the "data:mimeType;base64," prefix to get raw Base64
        const base64 = event.target.result.split(',')[1];
        setBase64Data({
          base64: base64,
          mimeType: 'application/pdf',
        });
      };
      reader.onerror = () => {
        setError("Failed to read the file.");
        setSelectedFile(null);
        setBase64Data(null);
      };
      reader.readAsDataURL(file);
    } else {
      setSelectedFile(null);
      setBase64Data(null);
    }
  };


  const handleSubmit = useCallback(async (e) => {
    e.preventDefault();
    setError(null);

    if (!base64Data || jobTitle.length < 3) {
      setError("Please upload your resume file and enter a valid job title.");
      return;
    }
    console.log("File data being sent:", {
      hasBase64: !!base64Data.base64,
      base64Length: base64Data.base64?.length,
      mimeType: base64Data.mimeType,
      first100Chars: base64Data.base64?.substring(0, 100),
      jobTitle: jobTitle,
      experienceLevel: experienceLevel
    });
    setLoading(true);
    setQuestions(null);

    try {
      // Pass the new file data and experience level to the API call
      const result = await callGeminiApi(base64Data, jobTitle, experienceLevel);
      if (result && result.questions) {
        setQuestions(result);
      } else {
        setError("AI failed to generate structured questions. The model may have failed to process the document content. Try again with a simple PDF.");
      }
    } catch (err) {
      // The error message from callGeminiApi is now more specific for 400/401/403
      setError(err.message || "An unexpected error occurred during API call.");
    } finally {
      setLoading(false);
    }
  }, [base64Data, jobTitle, experienceLevel]);

  const categorizedQuestions = questions?.questions.reduce((acc, q) => {
    const category = q.category || 'General';
    if (!acc[category]) {
      acc[category] = [];
    }
    acc[category].push(q);
    return acc;
  }, {});

  const experienceOptions = [
    'Fresher (0-1 Year)',
    'Junior (1-3 Years)',
    'Mid-Level (3-5 Years)',
    'Senior (5+ Years)',
    'Expert (8+ Years)'
  ];


  return (
    <div className="app">
      <div className="app-container">
        <header className="app-header">
          <h1 className="app-title">Interview Prep Agent</h1>
          <p className="app-subtitle">Tailored practice questions based on your résumé, powered by Gemini.</p>
        </header>

        <section className="config-section">
          <h2 className="section-title">1. Configure and Upload</h2>
          <form onSubmit={handleSubmit}>

            {/* Job Title Input */}
            <div className="form-group">
              <label htmlFor="jobTitle" className="form-label">Target Job Title</label>
              <input
                id="jobTitle"
                type="text"
                value={jobTitle}
                onChange={(e) => setJobTitle(e.target.value)}
                placeholder="e.g., Software Engineer, Data Scientist"
                className="form-input"
                required
              />
            </div>

            {/* Experience Level Select */}
            <div className="form-group">
              <label htmlFor="experienceLevel" className="form-label">Your Experience Level (Sets Difficulty)</label>
              <select
                id="experienceLevel"
                value={experienceLevel}
                onChange={(e) => setExperienceLevel(e.target.value)}
                className="form-input"
              >
                {experienceOptions.map(level => (
                  <option key={level} value={level}>{level}</option>
                ))}
              </select>
            </div>

            {/* File Upload Input */}
            <div className="form-group">
              <label htmlFor="resumeFile" className="form-label">
                Upload Resume (.pdf highly recommended)
              </label>
              <input
                id="resumeFile"
                type="file"
                accept=".pdf, .docx"
                onChange={handleFileChange}
                className="file-input"
              />
              {selectedFile && (
                <p className="file-selected">
                  File selected: <span className="file-name">{selectedFile.name}</span>
                </p>
              )}
            </div>

            {error && (
              <div className={`error-message ${error.includes('Warning') ? 'warning' : 'error'}`}>
                <strong>{error.includes('Warning') ? 'Note:' : 'Error:'}</strong> {error}
              </div>
            )}

            <button
              type="submit"
              disabled={loading || !selectedFile}
              className={`submit-button ${loading || !selectedFile ? 'disabled' : ''}`}
            >
              {loading ? (
                <span className="loading-content">
                  <svg className="spinner" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
                    <circle className="spinner-circle" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                    <path className="spinner-path" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
                  </svg>
                  Analyzing File and Generating Questions...
                </span>
              ) : 'Analyze Resume & Generate Questions'}
            </button>
          </form>
        </section>

        {questions && (
          <section className="questions-section">
            <h2 className="section-title">
              2. Generated Questions for: {questions.jobTitle || 'Unknown Role'}
            </h2>

            {categorizedQuestions && Object.keys(categorizedQuestions).map(category => (
              <div key={category} className="category-group">
                <h3 className="category-title">
                  {category} Questions
                </h3>
                <div className="questions-list">
                  {categorizedQuestions[category].map((q, index) => (
                    <div key={index} className="question-card">
                      <p className="question-text">Q: {q.question}</p>
                      <p className="question-hint">Hint: {q.hint}</p>
                    </div>
                  ))}
                </div>
              </div>
            ))}

            <p className="complexity-note">
              💡 Remember, the complexity of these questions is tailored for a **{experienceLevel}** role. Time to practice!
            </p>
          </section>
        )}
      </div>
    </div>
  );
};

export default App;