"""新增 Skill 正负面案例与验证记录表（skill_cases / skill_case_verifications）。"""

import sqlalchemy as sa
from alembic import op

revision = "0016"
down_revision = "0015"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "skill_cases",
        sa.Column("id", sa.Text(), nullable=False),
        sa.Column("asset_id", sa.Text(), nullable=False),
        sa.Column("polarity", sa.Text(), nullable=False),
        sa.Column("title", sa.Text(), nullable=False),
        sa.Column("input", sa.Text(), nullable=False),
        sa.Column("actual_output", sa.Text(), nullable=True),
        sa.Column("expected", sa.Text(), nullable=True),
        sa.Column("feedback", sa.Text(), nullable=True),
        sa.Column("rubric", sa.Text(), nullable=True),
        sa.Column("tags", sa.Text(), nullable=False, server_default=sa.text("'[]'")),
        sa.Column("pinned", sa.Integer(), nullable=False, server_default=sa.text("0")),
        sa.Column("source", sa.Text(), nullable=False, server_default=sa.text("'{}'")),
        sa.Column("created_at_rev", sa.Integer(), nullable=False),
        sa.Column("resolved_at_rev", sa.Integer(), nullable=True),
        sa.Column("resolved_verification_id", sa.Text(), nullable=True),
        sa.Column("resolved_at", sa.Text(), nullable=True),
        sa.Column("archived", sa.Integer(), nullable=False, server_default=sa.text("0")),
        sa.Column("created_at", sa.Text(), nullable=False),
        sa.Column("updated_at", sa.Text(), nullable=False),
        sa.CheckConstraint("polarity IN ('positive','negative')", name="ck_skill_cases_polarity"),
        sa.ForeignKeyConstraint(["asset_id"], ["assets.id"], name="fk_skill_cases_asset_id_assets"),
        sa.PrimaryKeyConstraint("id", name="pk_skill_cases"),
    )
    op.create_index(
        "ix_skill_cases_asset_vis",
        "skill_cases",
        ["asset_id", "archived", "resolved_at_rev", "created_at_rev"],
    )

    op.create_table(
        "skill_case_verifications",
        sa.Column("id", sa.Text(), nullable=False),
        sa.Column("case_id", sa.Text(), nullable=False),
        sa.Column("asset_rev_id", sa.Text(), nullable=False),
        sa.Column("asset_rev", sa.Integer(), nullable=False),
        sa.Column("status", sa.Text(), nullable=False),
        sa.Column("mode", sa.Text(), nullable=False),
        sa.Column("eval_run_id", sa.Text(), nullable=True),
        sa.Column("eval_item_id", sa.Text(), nullable=True),
        sa.Column("session_id", sa.Text(), nullable=True),
        sa.Column("score", sa.Float(), nullable=True),
        sa.Column("summary", sa.Text(), nullable=True),
        sa.Column("created_at", sa.Text(), nullable=False),
        sa.CheckConstraint(
            "status IN ('passed','failed','error','reopened')",
            name="ck_skill_case_verifications_status",
        ),
        sa.CheckConstraint(
            "mode IN ('eval_run','mcp','manual')",
            name="ck_skill_case_verifications_mode",
        ),
        sa.ForeignKeyConstraint(
            ["case_id"], ["skill_cases.id"], name="fk_skill_case_verifications_case_id_skill_cases"
        ),
        sa.ForeignKeyConstraint(
            ["asset_rev_id"],
            ["asset_revisions.id"],
            name="fk_skill_case_verifications_asset_rev_id_asset_revisions",
        ),
        sa.ForeignKeyConstraint(
            ["eval_run_id"], ["eval_runs.id"], name="fk_skill_case_verifications_eval_run_id_eval_runs"
        ),
        sa.ForeignKeyConstraint(
            ["eval_item_id"], ["eval_items.id"], name="fk_skill_case_verifications_eval_item_id_eval_items"
        ),
        sa.ForeignKeyConstraint(
            ["session_id"], ["sessions.id"], name="fk_skill_case_verifications_session_id_sessions"
        ),
        sa.PrimaryKeyConstraint("id", name="pk_skill_case_verifications"),
    )
    op.create_index(
        "ix_skill_case_verifications_case",
        "skill_case_verifications",
        ["case_id", "created_at"],
    )


def downgrade() -> None:
    op.drop_index("ix_skill_case_verifications_case", table_name="skill_case_verifications")
    op.drop_table("skill_case_verifications")
    op.drop_index("ix_skill_cases_asset_vis", table_name="skill_cases")
    op.drop_table("skill_cases")
