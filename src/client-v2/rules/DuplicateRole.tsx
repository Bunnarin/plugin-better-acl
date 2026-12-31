import { CopyOutlined } from '@ant-design/icons';
import { useFlowEngine } from '@nocobase/flow-engine';
import { Button, Form, Input, Modal } from 'antd';
import React, { useState } from 'react';
import { useT } from '../locale';

interface DuplicateRoleProps {
  roleName: string;
  title: string;
  onDuplicated: (roleName: string) => Promise<void>;
}

export function DuplicateRole({ roleName, title, onDuplicated }: DuplicateRoleProps) {
  const t = useT();
  const { api } = useFlowEngine().context;
  const [form] = Form.useForm<{ title: string }>();
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);

  const save = async (values: { title: string }) => {
    setSaving(true);
    try {
      const response = await api.resource('roles').duplicate({ filterByTk: roleName, values });
      await onDuplicated(response.data.data.name);
      setOpen(false);
    } catch {
      // The API client already shows the reason, and the form stays open to try again.
    }
    setSaving(false);
  };

  return (
    <>
      <Button size="small" icon={<CopyOutlined aria-hidden />} onClick={() => setOpen(true)}>
        {t('Duplicate role')}
      </Button>
      <Modal
        open={open}
        title={t('Duplicate role')}
        okText={t('Duplicate')}
        cancelText={t('Cancel')}
        confirmLoading={saving}
        destroyOnClose
        onOk={form.submit}
        onCancel={() => setOpen(false)}
      >
        <Form
          form={form}
          layout="vertical"
          preserve={false}
          initialValues={{ title: t('{{title}} (copy)', { title, interpolation: { escapeValue: false } }) }}
          onFinish={save}
        >
          <Form.Item
            name="title"
            label={t('Name of the new role')}
            extra={t(
              'The new role gets the same rules, permissions, menus and inherited roles. Users are not copied, and later changes to one role do not affect the other. A rule that both use still applies to both when you edit it.',
            )}
            rules={[{ required: true, whitespace: true, message: t('Enter a name for the new role') }]}
          >
            <Input autoFocus />
          </Form.Item>
        </Form>
      </Modal>
    </>
  );
}
