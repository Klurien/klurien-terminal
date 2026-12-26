"use client";

import { useState } from "react";

import { LESSONS } from "@/lib/learn";
import { usePersistentState } from "@/lib/hooks";

export default function LearnView() {
  const [lessonId, setLessonId] = useState(LESSONS[0].id);
  const [readIds, setReadIds] = usePersistentState<string[]>("klurien.learnRead.v1", []);
  const [revealed, setRevealed] = useState(false);
  const lesson = LESSONS.find((item) => item.id === lessonId) ?? LESSONS[0];
  const index = LESSONS.findIndex((item) => item.id === lesson.id);
  const isRead = readIds.includes(lesson.id);
  const progress = Math.round((readIds.length / LESSONS.length) * 100);

  const select = (id: string) => {
    setLessonId(id);
    setRevealed(false);
  };

  const toggleRead = () => {
    setReadIds((previous) =>
      previous.includes(lesson.id)
        ? previous.filter((id) => id !== lesson.id)
        : [...previous, lesson.id],
    );
  };

  return (
    <section className="learn-view" aria-label="Crypto learning center">
      <header className="view-head">
        <div>
          <h2>Learn</h2>
          <p>Short lessons on wallets, market structure, execution and risk.</p>
        </div>
        <div className="view-provenance">
          <div className="provenance-line">
            <span className="source-pill">{LESSONS.length} lessons</span>
            <span>{readIds.length} read</span>
          </div>
          <span className="provenance-time">Education only · not financial advice</span>
        </div>
      </header>

      <div className="learn-progress-row">
        <div
          className="learn-progress"
          role="progressbar"
          aria-label="Lesson progress"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={progress}
        >
          <span style={{ width: `${progress}%` }} />
        </div>
        <span className="learn-progress-label">
          {readIds.length} of {LESSONS.length} read · {progress}% complete
        </span>
      </div>

      <label className="learn-mobile-select">
        <span>Lesson</span>
        <select
          value={lesson.id}
          onChange={(event) => select(event.target.value)}
          aria-label="Choose a lesson"
        >
          {LESSONS.map((item, itemIndex) => (
            <option key={item.id} value={item.id}>
              {String(itemIndex + 1).padStart(2, "0")} · {item.title}
              {readIds.includes(item.id) ? " ✓" : ""}
            </option>
          ))}
        </select>
      </label>

      <div className="learn-grid">
        <nav className="learn-rail" aria-label="Lessons">
          {LESSONS.map((item, itemIndex) => (
            <button
              key={item.id}
              className={`learn-rail-item ${item.id === lesson.id ? "is-active" : ""} ${
                readIds.includes(item.id) ? "is-read" : ""
              }`}
              onClick={() => select(item.id)}
              aria-pressed={item.id === lesson.id}
            >
              <span className="learn-index">{String(itemIndex + 1).padStart(2, "0")}</span>
              <span className="learn-rail-title">
                <b>{item.title}</b>
                <small>
                  {item.kicker} · {item.minutes} min
                </small>
              </span>
              {readIds.includes(item.id) ? <span className="learn-check">✓</span> : null}
            </button>
          ))}
        </nav>

        <article className="learn-article" aria-label={lesson.title}>
          <div className="learn-article-head">
            <span className="learn-kicker">
              {lesson.kicker} · lesson {String(index + 1).padStart(2, "0")} of{" "}
              {String(LESSONS.length).padStart(2, "0")}
            </span>
            <h3>{lesson.title}</h3>
            <p>{lesson.summary}</p>
            <div className="learn-article-actions">
              <button className="workspace-action" onClick={toggleRead}>
                {isRead ? "Mark unread" : "Mark as read"}
              </button>
              <span className="learn-minutes">{lesson.minutes} min read</span>
            </div>
          </div>

          {lesson.sections.map((section) => (
            <section className="learn-section" key={section.heading}>
              <h4>{section.heading}</h4>
              {section.body.map((paragraph) => (
                <p key={paragraph.slice(0, 48)}>{paragraph}</p>
              ))}
              {section.note ? <aside className="learn-note">{section.note}</aside> : null}
            </section>
          ))}

          <section className="learn-terms">
            <h4>Key terms</h4>
            <dl>
              {lesson.terms.map((term) => (
                <div key={term.term}>
                  <dt>{term.term}</dt>
                  <dd>{term.definition}</dd>
                </div>
              ))}
            </dl>
          </section>

          <section className="learn-checkpoint">
            <span className="provider-section-label">Check yourself</span>
            <p className="learn-question">{lesson.checkpoint.question}</p>
            <div className="learn-options">
              {lesson.checkpoint.options.map((option, optionIndex) => {
                const chosen = revealed && optionIndex === lesson.checkpoint.answer;
                return (
                  <button
                    key={option}
                    className={`learn-option ${chosen ? "is-correct" : ""} ${
                      revealed && optionIndex !== lesson.checkpoint.answer ? "is-muted" : ""
                    }`}
                    onClick={() => setRevealed(true)}
                    disabled={revealed}
                  >
                    <span>{String.fromCharCode(65 + optionIndex)}</span>
                    {option}
                  </button>
                );
              })}
            </div>
            {revealed ? (
              <p className="learn-explanation">{lesson.checkpoint.explanation}</p>
            ) : (
              <button className="learn-reveal" onClick={() => setRevealed(true)}>
                Reveal answer
              </button>
            )}
          </section>

          <div className="learn-pager">
            <button
              className="workspace-action"
              onClick={() => select(LESSONS[Math.max(0, index - 1)].id)}
              disabled={index === 0}
            >
              ← Previous
            </button>
            <button
              className="workspace-action"
              onClick={() => select(LESSONS[Math.min(LESSONS.length - 1, index + 1)].id)}
              disabled={index === LESSONS.length - 1}
            >
              Next lesson →
            </button>
          </div>
        </article>
      </div>
    </section>
  );
}
