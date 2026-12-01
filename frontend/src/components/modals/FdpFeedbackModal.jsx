import React, { useState } from 'react';
import { Button, Typography, theme } from 'antd';
import {
  FormOutlined,
  ArrowRightOutlined,
  ClockCircleOutlined,
  SafetyCertificateOutlined,
  TeamOutlined,
} from '@ant-design/icons';
import { useSelector } from 'react-redux';
import { AppModal } from '../ui';

const { Title, Text, Paragraph } = Typography;

export const FDP_FEEDBACK_URL = 'https://forms.vibha.org/f/fdp-training-feedback-2026-27';

// Faculty-dashboard roles that receive this form (plain FACULTY role is excluded).
export const FDP_FEEDBACK_ROLES = ['TEACHER', 'FACULTY_COORDINATOR'];

// Bump the suffix when a new feedback cycle starts so everyone is prompted again.
const CYCLE = '2026-27';
const SEEN_KEY = `fdp_feedback_${CYCLE}_seen_session`;
const filledKey = (userId) => `fdp_feedback_${CYCLE}_filled_${userId || 'anon'}`;

const safeGet = (storage, key) => {
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
};

const safeSet = (storage, key, value) => {
  try {
    storage.setItem(key, value);
  } catch {
    /* storage unavailable – prompt may reappear */
  }
};

/**
 * Opens the form in a new tab.
 */
export const openFdpFeedbackForm = () => {
  window.open(FDP_FEEDBACK_URL, '_blank', 'noopener,noreferrer');
};

/**
 * Header button that always lets the user reach the form again.
 */
export const FdpFeedbackButton = ({ className = '' }) => (
  <Button
    icon={<FormOutlined />}
    onClick={openFdpFeedbackForm}
    className={`h-8 !rounded-lg font-medium ${className}`}
  >
    FDP Feedback
  </Button>
);

const HIGHLIGHTS = [
  { icon: <ClockCircleOutlined />, text: 'Takes only a few minutes to complete' },
  { icon: <TeamOutlined />, text: 'Helps us improve upcoming faculty development programs' },
  { icon: <SafetyCertificateOutlined />, text: 'Your responses are used for programme improvement only' },
];

/**
 * Login prompt asking the user to fill in the FDP training feedback form.
 *  - Shown at most once per login session.
 *  - Never shown again (for that user, on that browser) after "Fill out the form" is clicked.
 * Use <FdpFeedbackButton /> in the header as a permanent way back to the form.
 */
const FdpFeedbackModal = () => {
  const { token } = theme.useToken();
  const userId = useSelector((state) => state.auth?.user?.id);

  const [open, setOpen] = useState(
    () => !safeGet(localStorage, filledKey(userId)) && !safeGet(sessionStorage, SEEN_KEY)
  );

  const handleLater = () => {
    safeSet(sessionStorage, SEEN_KEY, '1');
    setOpen(false);
  };

  const handleFill = () => {
    safeSet(localStorage, filledKey(userId), '1');
    safeSet(sessionStorage, SEEN_KEY, '1');
    openFdpFeedbackForm();
    setOpen(false);
  };

  return (
    <AppModal
      open={open}
      onCancel={handleLater}
      centered
      width={480}
      title={null}
      footer={null}
      destroyOnClose
    >
      <div className="text-center pt-2">
        <div
          className="mx-auto mb-4 flex items-center justify-center rounded-full"
          style={{
            width: 64,
            height: 64,
            backgroundColor: token.colorPrimaryBg,
            color: token.colorPrimary,
            fontSize: 28,
          }}
        >
          <FormOutlined />
        </div>

        <Text
          className="uppercase tracking-wider font-semibold"
          style={{ color: token.colorPrimary, fontSize: 11 }}
        >
          Faculty Development Programme
        </Text>
        <Title level={4} className="!mt-1 !mb-2">
          FDP Training Feedback {CYCLE}
        </Title>
        <Paragraph type="secondary" className="!mb-5">
          We value your experience. Please take a moment to share your feedback on the FDP training
          you attended.
        </Paragraph>

        <div
          className="text-left rounded-xl p-4 mb-6 flex flex-col gap-3"
          style={{
            backgroundColor: token.colorFillQuaternary,
            border: `1px solid ${token.colorBorderSecondary}`,
          }}
        >
          {HIGHLIGHTS.map((item) => (
            <div key={item.text} className="flex items-start gap-3">
              <span style={{ color: token.colorPrimary, fontSize: 16, lineHeight: '22px' }}>
                {item.icon}
              </span>
              <Text style={{ fontSize: 13 }}>{item.text}</Text>
            </div>
          ))}
        </div>

        <div className="flex flex-col gap-2">
          <Button
            type="primary"
            size="large"
            block
            icon={<ArrowRightOutlined />}
            iconPosition="end"
            onClick={handleFill}
            className="!rounded-lg !font-semibold"
          >
            Fill out the form
          </Button>
          <Button type="text" block onClick={handleLater} style={{ color: token.colorTextSecondary }}>
            Remind me later
          </Button>
        </div>

        <Text type="secondary" className="block mt-3" style={{ fontSize: 11 }}>
          You can reopen the form anytime from the “FDP Feedback” button in the dashboard header.
        </Text>
      </div>
    </AppModal>
  );
};

export default FdpFeedbackModal;
