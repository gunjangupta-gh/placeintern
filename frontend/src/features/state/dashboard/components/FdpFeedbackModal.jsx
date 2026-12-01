import React, { useState } from 'react';
import { Button, Space, Typography } from 'antd';
import { FormOutlined } from '@ant-design/icons';
import { AppModal } from '../../../../components/ui';

const { Paragraph } = Typography;

export const FDP_FEEDBACK_URL = 'https://forms.vibha.org/f/fdp-training-feedback-2026-27';
const SEEN_KEY = 'state_fdp_feedback_modal_seen';

const hasSeen = () => {
  try {
    return sessionStorage.getItem(SEEN_KEY) === '1';
  } catch {
    return false;
  }
};

const markSeen = () => {
  try {
    sessionStorage.setItem(SEEN_KEY, '1');
  } catch {
    /* storage unavailable – modal may reappear on refresh */
  }
};

/**
 * Shown once per login session on the State dashboard.
 * Same form is shared with Teacher and Faculty Coordinator roles.
 */
const FdpFeedbackModal = () => {
  const [open, setOpen] = useState(() => !hasSeen());

  const handleClose = () => {
    markSeen();
    setOpen(false);
  };

  const handleFill = () => {
    window.open(FDP_FEEDBACK_URL, '_blank', 'noopener,noreferrer');
    handleClose();
  };

  return (
    <AppModal
      title={
        <Space>
          <FormOutlined />
          <span>FDP Training Feedback 2026-27</span>
        </Space>
      }
      open={open}
      onCancel={handleClose}
      width={520}
      footer={
        <Space>
          <Button onClick={handleClose}>Remind me later</Button>
          <Button type="primary" onClick={handleFill}>
            Fill out the form
          </Button>
        </Space>
      }
    >
      <Paragraph>
        Please share your feedback on the FDP training for 2026-27. The form opens in a new tab.
      </Paragraph>
    </AppModal>
  );
};

export default FdpFeedbackModal;
